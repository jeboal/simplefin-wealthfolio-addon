import type { HostAPI } from '@wealthfolio/addon-sdk';
import { ADDON_ID } from '../constants';
import type { SfBridgeError } from '../simplefin/parse';
import { recordDiagnostic } from './diagnostics';
import { storageKey } from './keys';

export interface AccountRunResult {
  sfAccountId: string;
  sfAccountName: string;
  orgName: string;
  wfAccountId: string;
  mode: 'CASH' | 'HOLDINGS';
  /** null when the account failed before anything was counted. */
  imported: number | null;
  skipped: number | null;
  duplicates: number | null;
  /** Populated only when this account failed; other accounts are unaffected. */
  error: string | null;
  /** Set when SimpleFIN and Wealthfolio balances disagree after the run. */
  balanceMismatch: { simplefin: string; wealthfolio: string } | null;
  /**
   * Why the balance check couldn't run, or null when it did run and agreed.
   * A clean run and a skipped check both leave `balanceMismatch` null, and
   * reporting them the same way lets a credit card — which Wealthfolio never
   * returns a balance for — read as "verified" when nothing was verified.
   *
   * Optional because runs recorded before this field existed carry neither
   * value; `undefined` there means "unknown", not "checked".
   */
  balanceUnchecked?: string | null;
  /**
   * Non-fatal problem worth showing the user — the account still synced.
   * Distinct from `error`, which means the account produced nothing.
   */
  warning?: string | null;
}

export interface SyncRun {
  startedAt: string;
  finishedAt: string;
  accounts: AccountRunResult[];
  bridgeErrors: SfBridgeError[];
}

/**
 * The run count is a ceiling; older runs are also trimmed when the serialized
 * device-sync payload would exceed the host's 250,000-byte storage limit.
 */
export const HISTORY_LIMIT = 20;

const HISTORY_KEY = storageKey('history');
// Mirrors Wealthfolio's MAX_ADDON_STORAGE_SYNC_PAYLOAD_LEN storage-write limit.
const MAX_HISTORY_SYNC_PAYLOAD_BYTES = 250_000;

function serializeHistory(history: SyncRun[]): { value: string; syncPayloadBytes: number } {
  const value = JSON.stringify(history);
  const syncPayload = JSON.stringify({
    addon_id: ADDON_ID,
    key: HISTORY_KEY,
    value,
  });
  return {
    value,
    syncPayloadBytes: new TextEncoder().encode(syncPayload).length,
  };
}

function snapshotError(error: unknown): Record<string, unknown> {
  if ((typeof error !== 'object' && typeof error !== 'function') || error === null) {
    return { value: error };
  }

  const value = error as Record<string, unknown>;
  const keys = new Set([
    ...Object.getOwnPropertyNames(error),
    ...Object.keys(value),
    'name',
    'message',
    'stack',
    'code',
    'status',
    'statusCode',
    'request',
    'response',
    'data',
    'body',
    'details',
    'cause',
  ]);
  const snapshot: Record<string, unknown> = {};
  for (const key of keys) {
    try {
      const property = value[key];
      if (property !== undefined) snapshot[key] = property;
    } catch (readError) {
      snapshot[key] = `[could not read: ${String(readError)}]`;
    }
  }
  return snapshot;
}

export class HistoryPersistenceError extends Error {
  readonly diagnosticDetails: Record<string, unknown>;
  readonly run: SyncRun;

  constructor(
    phase: 'read' | 'serialize' | 'size' | 'write',
    cause: unknown,
    run: SyncRun,
    details: Record<string, unknown> = {},
  ) {
    const operation = {
      read: 'read sync run history from Wealthfolio storage',
      serialize: 'serialize sync run history',
      size: 'fit sync run history within Wealthfolio storage sync payload limit',
      write: 'write sync run history to Wealthfolio storage',
    }[phase];
    const causeDetails = snapshotError(cause);
    const causeMessage = String(causeDetails.message ?? causeDetails.value ?? cause);
    const code =
      causeDetails.code !== undefined
        ? ` (code: ${String(causeDetails.code)})`
        : '';
    super(`Could not ${operation}: ${causeMessage}${code}`);
    this.name = 'HistoryPersistenceError';
    this.run = run;
    this.diagnosticDetails = {
      phase,
      storageKey: HISTORY_KEY,
      hostError: causeDetails,
      attemptedRun: run,
      ...details,
    };
  }
}

export async function readHistory(api: HostAPI): Promise<SyncRun[]> {
  const raw = await api.storage.get(HISTORY_KEY);
  if (!raw) return [];

  try {
    return JSON.parse(raw) as SyncRun[];
  } catch (error) {
    await recordDiagnostic(api, 'Read sync history found invalid JSON', error, {
      details: { response: { storedHistory: raw } },
    });
    return [];
  }
}

export async function appendRun(api: HostAPI, run: SyncRun): Promise<void> {
  let history: SyncRun[];
  try {
    history = await readHistory(api);
  } catch (error) {
    throw new HistoryPersistenceError('read', error, run, {
      request: { operation: 'api.storage.get', key: HISTORY_KEY },
    });
  }
  const newestFirst = [run, ...history].slice(0, HISTORY_LIMIT);
  let next = newestFirst;
  let serializedHistory: ReturnType<typeof serializeHistory>;
  try {
    serializedHistory = serializeHistory(next);
    while (
      serializedHistory.syncPayloadBytes > MAX_HISTORY_SYNC_PAYLOAD_BYTES &&
      next.length > 1
    ) {
      next = next.slice(0, -1);
      serializedHistory = serializeHistory(next);
    }
  } catch (error) {
    throw new HistoryPersistenceError('serialize', error, run, {
      request: { operation: 'JSON.stringify', key: HISTORY_KEY },
      historyEntries: next.length,
      history: next,
    });
  }

  if (serializedHistory.syncPayloadBytes > MAX_HISTORY_SYNC_PAYLOAD_BYTES) {
    throw new HistoryPersistenceError(
      'size',
      new Error(
        `The current sync run requires a ${serializedHistory.syncPayloadBytes}-byte storage payload; ` +
          `Wealthfolio allows up to ${MAX_HISTORY_SYNC_PAYLOAD_BYTES} bytes.`,
      ),
      run,
      {
        historyEntries: next.length,
        serializedBytes: new TextEncoder().encode(serializedHistory.value).length,
        syncPayloadBytes: serializedHistory.syncPayloadBytes,
        maxSyncPayloadBytes: MAX_HISTORY_SYNC_PAYLOAD_BYTES,
      },
    );
  }

  try {
    await api.storage.set(HISTORY_KEY, serializedHistory.value);
  } catch (error) {
    throw new HistoryPersistenceError('write', error, run, {
      request: { operation: 'api.storage.set', key: HISTORY_KEY, value: serializedHistory.value },
      historyEntries: next.length,
      serializedBytes: new TextEncoder().encode(serializedHistory.value).length,
      syncPayloadBytes: serializedHistory.syncPayloadBytes,
      droppedHistoryEntries: newestFirst.length - next.length,
    });
  }
}
