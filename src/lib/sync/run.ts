import type { AccountType, HostAPI } from '@wealthfolio/addon-sdk';
import { fetchAccounts } from '../simplefin/client';
import type { SfAccount, SfBridgeError, SfTransaction } from '../simplefin/parse';
import { cashAccountIdsFrom, type AccountMapping, type SyncConfig } from '../storage/config';
import { appendRun, type AccountRunResult, type SyncRun } from '../storage/history';
import { recordDiagnostic } from '../storage/diagnostics';
import { readStaging, writeStaging, type StagedCandidate } from '../storage/staging';
import { readWatermark, writeWatermark } from '../storage/watermark';
import { activityEpoch, syncCashAccount } from './activities';
import { compareBalances, type BalanceCheck } from './balance';
import { buildOpeningBalanceActivity, sumDecimal } from './openingBalance';
import { runReconciliation } from './reconciliation';
import { syncHoldingsAccount } from './snapshots';

/**
 * Re-fetch overlap. The Bridge can post a transaction days after its posted
 * date, so each run asks for a window before the watermark and relies on the
 * recent-id set to discard what we already pushed.
 */
const OVERLAP_DAYS = 7;
const SECONDS_PER_DAY = 86_400;

/**
 * The Bridge advises against requesting more than 45 days of history in one
 * call (older requests come back with an advisory error). A first sync has
 * no need to push right up against that limit anyway — the opening-balance
 * plug below covers whatever real history this can't reach.
 */
const FULL_HISTORY_DAYS = 40;

async function recordBridgeErrors(
  api: HostAPI,
  errors: SfBridgeError[],
  accountIds: string[],
): Promise<void> {
  for (const bridgeError of errors) {
    await recordDiagnostic(
      api,
      `SimpleFIN Bridge returned an account error (${bridgeError.code})`,
      new Error(bridgeError.msg),
      {
        details: {
          request: {
            method: 'GET',
            endpoint: '/accounts',
            accountIds,
          },
          response: bridgeError,
        },
      },
    );
  }
}

function bridgeErrorsAsError(errors: SfBridgeError[], accountId: string): Error {
  const error = new Error(errors.map((bridgeError) => bridgeError.msg).join('; '));
  Object.assign(error, {
    diagnosticDetails: {
      request: { method: 'GET', endpoint: '/accounts', accountIds: [accountId] },
      response: errors,
    },
  });
  return error;
}

/**
 * Plugs the gap between SimpleFIN's current balance and whatever the
 * full-history pull actually landed in Wealthfolio, as one synthetic
 * DEPOSIT/WITHDRAWAL activity. No-op on a credit-card account — see
 * `buildOpeningBalanceActivity`.
 *
 * The post-import Wealthfolio balance is computed here, not read back from
 * the host: `portfolio.recalculate()` resolving is not a reliable signal
 * that `portfolio.getLatestValuations()` reflects the activities just
 * imported — confirmed against a live host, where a `recalculate()` +
 * `getLatestValuations()` read immediately after import came back against
 * the pre-import (empty) balance, silently doubling the plug by the whole
 * real-history total. `preSyncBalance` (read once, before this run touched
 * anything) plus the signed sum of what actually got imported this run can't
 * race with anything, since both are already-known values.
 */
async function pushOpeningBalance(
  api: HostAPI,
  mapping: AccountMapping,
  sfAccount: SfAccount,
  preSyncBalance: string | null,
  importedTxns: SfTransaction[],
  destinationAccountType: AccountType,
  currency: string,
): Promise<number> {
  const wfBalance = sumDecimal([preSyncBalance ?? '0', ...importedTxns.map((t) => t.amount)]);

  // Anchored on the same instant that dates the activities themselves
  // (`activityEpoch`), not on `posted` — otherwise a transaction dated by its
  // earlier `transacted_at` would sit before the opening entry meant to
  // precede it.
  const posted = sfAccount.transactions.filter((t) => !t.pending);
  const earliestPosted =
    posted.length > 0 ? Math.min(...posted.map((t) => activityEpoch(t))) : null;

  const plug = buildOpeningBalanceActivity(
    {
      sfBalance: sfAccount.balance,
      wfBalance,
      earliestPosted,
      balanceDate: sfAccount.balanceDate,
    },
    mapping,
    currency,
    destinationAccountType,
  );
  if (!plug) return 0;

  let checked;
  try {
    [checked] = await api.activities.checkImport([plug]);
  } catch (error) {
    await recordDiagnostic(api, 'Opening-balance activities.checkImport rejected the request', error, {
      details: { request: { accountId: mapping.wfAccountId, rows: [plug] } },
    });
    throw error;
  }
  if (!checked.isValid) {
    await recordDiagnostic(
      api,
      'Opening-balance activities.checkImport returned an invalid row',
      new Error('Wealthfolio marked the opening-balance activity invalid'),
      {
        details: {
          request: { accountId: mapping.wfAccountId, rows: [plug] },
          response: checked,
        },
      },
    );
    return 0;
  }
  if (checked.duplicateOfId) return 0;

  try {
    await api.activities.import([checked]);
  } catch (error) {
    await recordDiagnostic(api, 'Opening-balance activities.import rejected the request', error, {
      details: { request: { accountId: mapping.wfAccountId, rows: [checked] } },
    });
    throw error;
  }
  return 1;
}

async function syncOne(
  api: HostAPI,
  mapping: AccountMapping,
  sfAccount: SfAccount | undefined,
  accountFetchError: Error | undefined,
  wfBalances: Map<string, string>,
  wfAccountTypes: Map<string, AccountType>,
  wfAccountCurrencies: Map<string, string>,
  paymentKeywords: string[],
  transferKeywords: string[],
): Promise<{ accountResult: AccountRunResult; candidates: StagedCandidate[] }> {
  const base: AccountRunResult = {
    sfAccountId: mapping.sfAccountId,
    sfAccountName: mapping.sfAccountName,
    orgName: mapping.orgName,
    wfAccountId: mapping.wfAccountId,
    mode: mapping.mode,
    imported: null,
    skipped: null,
    duplicates: null,
    error: null,
    balanceMismatch: null,
    balanceUnchecked: null,
    warning: null,
  };

  if (!sfAccount) {
    await recordDiagnostic(
      api,
      'SimpleFIN accounts response did not contain a mapped account',
      new Error(
        `SimpleFIN account ${mapping.sfAccountId} was not returned by the Bridge. ` +
          'It may have been disconnected — re-check the mapping.',
      ),
      {
        details: {
          request: { accountId: mapping.sfAccountId },
          response: { accountFound: false },
        },
      },
    );
    return {
      accountResult: {
        ...base,
        error:
          `SimpleFIN account ${mapping.sfAccountId} was not returned by the Bridge. ` +
          'It may have been disconnected — re-check the mapping.',
      },
      candidates: [],
    };
  }

  let operation = 'prepare mapped account';
  try {
    if (mapping.mode === 'HOLDINGS') {
      if (accountFetchError) {
        operation = 'fetch full holdings data from SimpleFIN Bridge';
        throw accountFetchError;
      }

      operation = 'check and import holdings snapshot';
      const { imported, skipped, unresolvedSymbols, dateAdjustment } = await syncHoldingsAccount(
        api,
        mapping,
        sfAccount,
      );
      const noHoldingsWarning =
        sfAccount.holdings.length === 0
          ? 'SimpleFIN returned no security holdings; snapshot contains cash balance only'
          : null;
      if (noHoldingsWarning) {
        await recordDiagnostic(
          api,
          'SimpleFIN returned no security holdings for HOLDINGS account',
          new Error(noHoldingsWarning),
          {
            details: {
              request: { accountId: mapping.sfAccountId },
              response: { holdingsCount: sfAccount.holdings.length },
            },
          },
        );
      }
      const balance = compareBalances(
        sfAccount.balance,
        wfBalances.get(mapping.wfAccountId) ?? null,
      );
      return {
        accountResult: {
          ...base,
          imported,
          skipped,
          duplicates: 0,
          balanceMismatch: balance.mismatch,
          balanceUnchecked: balance.unchecked,
          warning: [
            noHoldingsWarning,
            unresolvedSymbols.length > 0
              ? `Wealthfolio could not resolve ${unresolvedSymbols.join(', ')} — ` +
                'those holdings may be priced against the wrong security'
              : null,
            dateAdjustment
              ? `Snapshot date adjusted from ${dateAdjustment.from} to ${dateAdjustment.to} ` +
                'to fit Wealthfolio’s accepted date range'
              : null,
          ]
            .filter((warning): warning is string => warning !== null)
            .join('; ') || null,
        },
        candidates: [],
      };
    }

    operation = 'read sync watermark';
    if (accountFetchError) {
      operation = 'fetch cash transaction history from SimpleFIN Bridge';
      throw accountFetchError;
    }

    const watermark = await readWatermark(api, mapping.wfAccountId);
    const isFirstSync = watermark.lastPosted === 0;
    operation = 'prepare cash transaction import';
    const syncSfAccount = sfAccount;

    const destinationAccountType = wfAccountTypes.get(mapping.wfAccountId) ?? 'CASH';
    // Activities register in the Wealthfolio account's own currency, not
    // whatever the Bridge reports for the source account — this addon does no
    // FX conversion, so the two must agree. Falls back to the Bridge's
    // currency only if the account lookup above came back empty (e.g. the
    // diagnostic `accounts.getAll()` read failed).
    const destinationCurrency = wfAccountCurrencies.get(mapping.wfAccountId) ?? syncSfAccount.currency;
    const {
      result,
      watermark: next,
      candidates,
      importedTxns,
    } = await syncCashAccount(
      api,
      mapping,
      syncSfAccount,
      watermark,
      destinationAccountType,
      destinationCurrency,
      paymentKeywords,
      transferKeywords,
    );
    operation = 'write sync watermark';
    await writeWatermark(api, mapping.wfAccountId, next);

    operation = 'import opening-balance activity';
    const plugImported = isFirstSync
      ? await pushOpeningBalance(
          api,
          mapping,
          syncSfAccount,
          wfBalances.get(mapping.wfAccountId) ?? null,
          importedTxns,
          destinationAccountType,
          destinationCurrency,
        )
      : 0;

    // A first-sync account's balance was just brought into agreement by the
    // plug above (or never disagreed); comparing against the pre-run snapshot
    // in wfBalances would flag a stale, misleading mismatch.
    const balance: BalanceCheck = isFirstSync
      ? {
          mismatch: null,
          unchecked:
            'first sync, where the opening-balance entry has just brought the two ' +
            'into agreement',
        }
      : compareBalances(sfAccount.balance, wfBalances.get(mapping.wfAccountId) ?? null);

    return {
      accountResult: {
        ...base,
        imported: result.imported + plugImported,
        skipped: result.skipped,
        duplicates: result.duplicates,
        balanceMismatch: balance.mismatch,
        balanceUnchecked: balance.unchecked,
      },
      candidates,
    };
  } catch (error) {
    // Per-institution isolation is a hard invariant: record and continue.
    const message = error instanceof Error ? error.message : String(error);
    await recordDiagnostic(
      api,
      `${operation} failed for ${mapping.sfAccountName} (${mapping.sfAccountId})`,
      error,
      {
        details: {
          wealthfolioAccountId: mapping.wfAccountId,
          simplefinAccountId: mapping.sfAccountId,
          mode: mapping.mode,
        },
      },
    );
    api.logger.error(`[simplefin] account ${mapping.sfAccountName} failed: ${message}`);
    return { accountResult: { ...base, error: message }, candidates: [] };
  }
}

async function runSyncCore(
  api: HostAPI,
  config: SyncConfig,
  setOperation: (operation: string) => void,
): Promise<SyncRun> {
  setOperation('validate SimpleFIN connection');
  if (!config.baseUrl) {
    throw new Error('Not connected to SimpleFIN — claim a setup token first.');
  }
  const baseUrl = config.baseUrl;

  const startedAt = new Date().toISOString();

  setOperation('read mapped-account sync watermarks');
  // Keep the balance/holdings request small: requesting transaction history
  // for every mapped account in this call is what can exceed the Bridge
  // broker's 20-second timeout.
  const watermarks = await Promise.all(
    config.mappings.map((m) => readWatermark(api, m.wfAccountId)),
  );
  const oldestWatermark = watermarks.reduce(
    (min, wm) => (wm.lastPosted > 0 && wm.lastPosted < min ? wm.lastPosted : min),
    Number.POSITIVE_INFINITY,
  );
  const watermarkFloor = oldestWatermark - OVERLAP_DAYS * SECONDS_PER_DAY;

  // A mapping added after its sibling accounts already have recent watermarks
  // would otherwise inherit their (much later) shared start date and never
  // get its own history. `lookbackDays` guarantees every sync reaches back at
  // least that far, regardless of what the other accounts' watermarks say.
  const nowSeconds = Math.floor(Date.now() / 1000);
  const lookbackFloor = nowSeconds - config.lookbackDays * SECONDS_PER_DAY;

  const startDate = Math.max(0, Math.min(watermarkFloor, lookbackFloor));

  setOperation('request account data from SimpleFIN Bridge');
  const { accounts, errors: balanceErrors } = await fetchAccounts(api.network, baseUrl, {
    accountIds: config.mappings.map((m) => m.sfAccountId),
    balancesOnly: true,
  });
  await recordBridgeErrors(
    api,
    balanceErrors,
    config.mappings.map((mapping) => mapping.sfAccountId),
  );
  const bySfId = new Map(accounts.map((account) => [account.id, account]));
  const watermarkByWfAccountId = new Map(
    config.mappings.map((mapping, index) => [mapping.wfAccountId, watermarks[index]]),
  );
  const bridgeErrorsByKey = new Map(balanceErrors.map((error) => [error.key, error]));
  const accountFetchErrors = new Map<string, Error>();

  // HOLDINGS snapshots need positions, which balances-only responses omit.
  // Fetch each mapped investment account separately so one Bridge failure
  // does not prevent other accounts from syncing.
  setOperation('request full holdings data from SimpleFIN Bridge');
  const holdingsMappings = config.mappings.filter((mapping) => mapping.mode === 'HOLDINGS');
  const holdingsFetches = await Promise.all(
    holdingsMappings.map(async (mapping) => {
      try {
        const result = await fetchAccounts(api.network, baseUrl, {
          accountIds: [mapping.sfAccountId],
        });
        return { mapping, ...result, fetchError: null as Error | null };
      } catch (error) {
        return {
          mapping,
          accounts: [] as SfAccount[],
          errors: [] as SfBridgeError[],
          fetchError: error instanceof Error ? error : new Error(String(error)),
        };
      }
    }),
  );
  for (const result of holdingsFetches) {
    for (const bridgeError of result.errors) {
      bridgeErrorsByKey.set(bridgeError.key, bridgeError);
    }
    await recordBridgeErrors(api, result.errors, [result.mapping.sfAccountId]);

    let fetchError = result.fetchError;
    if (!fetchError && result.errors.length > 0) {
      fetchError = bridgeErrorsAsError(result.errors, result.mapping.sfAccountId);
    }

    const fullDataAccount = result.accounts.find(
      (account) => account.id === result.mapping.sfAccountId,
    );
    if (fetchError) {
      accountFetchErrors.set(result.mapping.sfAccountId, fetchError);
      continue;
    }

    if (!fullDataAccount) {
      accountFetchErrors.set(
        result.mapping.sfAccountId,
        new Error(
          `SimpleFIN did not return full holdings data for ${result.mapping.sfAccountName} ` +
            `(${result.mapping.sfAccountId}).`,
        ),
      );
      continue;
    }

    const balanceAccount = bySfId.get(result.mapping.sfAccountId);
    bySfId.set(
      result.mapping.sfAccountId,
      balanceAccount
        ? { ...balanceAccount, holdings: fullDataAccount.holdings }
        : fullDataAccount,
    );
  }

  // Transactions are only needed for CASH mappings. Fetch each account
  // independently so one slow or broken institution does not block the rest;
  // a first sync gets the existing 40-day opening-balance history window.
  setOperation('request cash transaction history from SimpleFIN Bridge');
  const cashMappings = config.mappings.filter((mapping) => mapping.mode === 'CASH');
  const transactionFetches = await Promise.all(
    cashMappings.map(async (mapping) => {
      const watermark = watermarkByWfAccountId.get(mapping.wfAccountId);
      const transactionStartDate =
        watermark?.lastPosted === 0
          ? nowSeconds - FULL_HISTORY_DAYS * SECONDS_PER_DAY
          : startDate;
      try {
        const result = await fetchAccounts(api.network, baseUrl, {
          startDate: transactionStartDate,
          accountIds: [mapping.sfAccountId],
        });
        return { mapping, ...result, fetchError: null as Error | null };
      } catch (error) {
        return {
          mapping,
          accounts: [] as SfAccount[],
          errors: [] as SfBridgeError[],
          fetchError: error instanceof Error ? error : new Error(String(error)),
        };
      }
    }),
  );

  const transactionFetchErrors = accountFetchErrors;
  for (const result of transactionFetches) {
    for (const bridgeError of result.errors) {
      bridgeErrorsByKey.set(bridgeError.key, bridgeError);
    }
    await recordBridgeErrors(api, result.errors, [result.mapping.sfAccountId]);

    let fetchError = result.fetchError;
    if (!fetchError && result.errors.length > 0) {
      fetchError = bridgeErrorsAsError(result.errors, result.mapping.sfAccountId);
    }

    const transactionAccount = result.accounts.find(
      (account) => account.id === result.mapping.sfAccountId,
    );
    if (!fetchError && !transactionAccount) {
      fetchError = new Error(
        `SimpleFIN did not return transaction history for ${result.mapping.sfAccountName} ` +
          `(${result.mapping.sfAccountId}).`,
      );
    }

    if (fetchError) {
      transactionFetchErrors.set(result.mapping.sfAccountId, fetchError);
      continue;
    }

    const balanceAccount = bySfId.get(result.mapping.sfAccountId);
    if (balanceAccount && transactionAccount) {
      bySfId.set(result.mapping.sfAccountId, {
        ...balanceAccount,
        transactions: transactionAccount.transactions,
      });
    }
  }

  // Wealthfolio balances for the post-sync mismatch check. A failure here must
  // not fail the run — the check is diagnostic, so it degrades to "unavailable".
  // The balance comes from `portfolio.getLatestValuations` — confirmed against
  // a live host that `accounts.getAll()` doesn't carry a `balance` field at all.
  const wfBalances = new Map<string, string>();
  const wfAccountTypes = new Map<string, AccountType>();
  const wfAccountCurrencies = new Map<string, string>();
  setOperation('read Wealthfolio accounts and pre-sync valuations');
  try {
    for (const account of await api.accounts.getAll()) {
      wfAccountTypes.set(account.id, account.accountType);
      wfAccountCurrencies.set(account.id, account.currency);
    }
    await api.portfolio.recalculate();
    const valuations = await api.portfolio.getLatestValuations(
      config.mappings.map((m) => m.wfAccountId),
    );
    for (const valuation of valuations) {
      if (Number.isFinite(valuation.cashBalance)) {
        wfBalances.set(valuation.accountId, String(valuation.cashBalance));
      }
    }
  } catch (error) {
    await recordDiagnostic(api, 'Read Wealthfolio accounts and pre-sync valuations', error, {
      details: {
        request: {
          wealthfolioAccountIds: config.mappings.map((mapping) => mapping.wfAccountId),
        },
      },
    });
    api.logger.error(
      `[simplefin] could not read Wealthfolio balances for the mismatch check: ${String(error)}`,
    );
  }

  // Sequential on purpose: the host import APIs are shared state, and a serial
  // run keeps one slow institution from being blamed for another's timeout.
  const results: AccountRunResult[] = [];
  const detectedCandidates: StagedCandidate[] = [];
  for (const mapping of config.mappings) {
    setOperation(`sync mapped account ${mapping.sfAccountName} (${mapping.sfAccountId})`);
    const { accountResult, candidates } = await syncOne(
      api,
      mapping,
      bySfId.get(mapping.sfAccountId),
      accountFetchErrors.get(mapping.sfAccountId),
      wfBalances,
      wfAccountTypes,
      wfAccountCurrencies,
      config.paymentKeywords,
      config.transferKeywords,
    );
    results.push(accountResult);
    detectedCandidates.push(...candidates);
  }

  // Best-effort: refresh the host's own cached valuations to reflect what
  // this run just imported, for whatever reads them next. Nothing in this
  // run's own results depends on it, so a failure here is not fatal.
  setOperation('refresh Wealthfolio valuations after import');
  try {
    await api.portfolio.recalculate();
  } catch (error) {
    await recordDiagnostic(api, 'Refresh Wealthfolio valuations after import', error);
    api.logger.error(`[simplefin] post-sync portfolio.recalculate failed: ${String(error)}`);
  }

  const cashAccountIds = cashAccountIdsFrom(config.mappings, (id) => wfAccountTypes.get(id));
  setOperation('reconcile staged transactions');
  try {
    const existingStaging = await readStaging(api);
    const { candidates: remainingCandidates } = await runReconciliation(
      api,
      [...existingStaging, ...detectedCandidates],
      cashAccountIds,
      nowSeconds,
    );
    await writeStaging(api, remainingCandidates);
  } catch (error) {
    await recordDiagnostic(api, 'Reconcile staged transactions', error, {
      details: {
        request: {
          cashAccountIds,
          detectedCandidates,
        },
      },
    });
    // Reconciliation is a secondary pass over transactions that already
    // synced successfully — a failure here must not undo or block the run
    // that already happened.
    api.logger.error(`[simplefin] reconciliation pass failed: ${String(error)}`);
  }

  const run: SyncRun = {
    startedAt,
    finishedAt: new Date().toISOString(),
    accounts: results,
    bridgeErrors: Array.from(bridgeErrorsByKey.values()),
  };

  setOperation('save sync run history');
  try {
    await appendRun(api, run);
  } catch (error) {
    await recordDiagnostic(api, 'Save sync run history failed (best effort)', error);
  }
  return run;
}

export async function runSync(api: HostAPI, config: SyncConfig): Promise<SyncRun> {
  let operation = 'initialize sync';
  try {
    return await runSyncCore(api, config, (next) => {
      operation = next;
    });
  } catch (error) {
    await recordDiagnostic(api, `Sync failed during: ${operation}`, error);
    throw error;
  }
}
