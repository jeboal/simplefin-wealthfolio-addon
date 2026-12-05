import type { Account, HostAPI } from '@wealthfolio/addon-sdk';
import { Alert, AlertDescription, Button, Tabs, TabsContent, TabsList, TabsTrigger } from '@wealthfolio/ui';
import { Loader2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { AccountMapTable } from '../components/AccountMapTable';
import { BridgeErrorBanner } from '../components/BridgeErrorBanner';
import { DiagnosticLog } from '../components/DiagnosticLog';
import { HistoryList } from '../components/HistoryList';
import { SettingsPanel } from '../components/SettingsPanel';
import { SetupCard } from '../components/SetupCard';
import { StagedTransactionsList } from '../components/StagedTransactionsList';
import { SyncSummary } from '../components/SyncSummary';
import { fetchAccounts } from '../lib/simplefin/client';
import type { SfAccount } from '../lib/simplefin/parse';
import { bridgeDashboardUrl } from '../lib/simplefin/url';
import { cardAccountIdsFrom, cashAccountIdsFrom, readConfig, writeConfig, type AccountMapping, type SyncConfig } from '../lib/storage/config';
import { recordDiagnostic } from '../lib/storage/diagnostics';
import { readHistory, type SyncRun } from '../lib/storage/history';
import { runSync } from '../lib/sync/run';

export interface SyncPageProps {
  api: HostAPI;
}

export function SyncPage({ api }: SyncPageProps) {
  const [config, setConfig] = useState<SyncConfig | null>(null);
  const [sfAccounts, setSfAccounts] = useState<SfAccount[]>([]);
  const [wfAccounts, setWfAccounts] = useState<Account[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [lastRun, setLastRun] = useState<SyncRun | null>(null);
  const [history, setHistory] = useState<SyncRun[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);

  async function loadConfig() {
    try {
      setConfig(await readConfig(api));
    } catch (err) {
      await recordDiagnostic(api, 'Load addon configuration', err);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    loadConfig();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!config?.baseUrl) return;
    const baseUrl = config.baseUrl;

    setError(null);
    setLoadingAccounts(true);
    Promise.all([
      fetchAccounts(api.network, baseUrl, { balancesOnly: true }),
      api.accounts.getAll(),
      readHistory(api),
    ])
      .then(([{ accounts }, wfAccountList, historyList]) => {
        setSfAccounts(accounts);
        setWfAccounts(wfAccountList);
        setHistory(historyList);
      })
      .catch(async (err) => {
        await recordDiagnostic(api, 'Load SimpleFIN and Wealthfolio accounts', err, {
          details: {
            request: {
              simplefin: { method: 'GET', endpoint: '/accounts' },
              wealthfolio: { operation: 'accounts.getAll' },
            },
          },
        });
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => setLoadingAccounts(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.baseUrl]);

  async function handleSync() {
    if (!config?.baseUrl) return;
    setSyncing(true);
    setSyncError(null);
    try {
      const run = await runSync(api, config);
      setLastRun(run);
      try {
        setHistory(await readHistory(api));
      } catch (err) {
        await recordDiagnostic(api, 'Reload sync history after sync (best effort)', err);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSyncError(message);
    } finally {
      setSyncing(false);
    }
  }

  async function persistMappings(mappings: AccountMapping[]) {
    if (!config) return;
    const previous = config;
    const next = { ...config, mappings };
    setConfig(next);
    try {
      await writeConfig(api, next);
    } catch (err) {
      await recordDiagnostic(api, 'Save account mappings', err, { details: { request: next } });
      setConfig(previous);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function persistLookbackDays(lookbackDays: number) {
    if (!config) return;
    const previous = config;
    const next = { ...config, lookbackDays };
    setConfig(next);
    try {
      await writeConfig(api, next);
    } catch (err) {
      await recordDiagnostic(api, 'Save sync lookback window', err, { details: { request: next } });
      setConfig(previous);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function persistPaymentKeywords(paymentKeywords: string[]) {
    if (!config) return;
    const previous = config;
    const next = { ...config, paymentKeywords };
    setConfig(next);
    try {
      await writeConfig(api, next);
    } catch (err) {
      await recordDiagnostic(api, 'Save payment detection keywords', err, { details: { request: next } });
      setConfig(previous);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function persistTransferKeywords(transferKeywords: string[]) {
    if (!config) return;
    const previous = config;
    const next = { ...config, transferKeywords };
    setConfig(next);
    try {
      await writeConfig(api, next);
    } catch (err) {
      await recordDiagnostic(api, 'Save transfer detection keywords', err, { details: { request: next } });
      setConfig(previous);
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const diagnosticsDisclosure = (
    <details className="space-y-3">
      <summary
        className="cursor-pointer text-sm font-medium"
        onClick={() => setDiagnosticsOpen(true)}
      >
        Local diagnostics
      </summary>
      {diagnosticsOpen && (
        <div className="pt-2">
          <DiagnosticLog api={api} />
        </div>
      )}
    </details>
  );

  if (!config) {
    return error ? (
      <>
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
        {diagnosticsDisclosure}
      </>
    ) : null;
  }

  if (!config.baseUrl) {
    return (
      <div className="space-y-4">
        <SetupCard api={api} onConnected={loadConfig} />
        {diagnosticsDisclosure}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {lastRun && (
        <BridgeErrorBanner errors={lastRun.bridgeErrors} dashboardUrl={bridgeDashboardUrl(config.baseUrl)} />
      )}
      <Tabs defaultValue="accounts" orientation="vertical" className="flex items-start gap-4">
        <div className="flex w-40 shrink-0 flex-col gap-2">
          <TabsList className="flex h-fit flex-col items-stretch gap-1">
            <TabsTrigger value="accounts" className="justify-start">
              Accounts
            </TabsTrigger>
            <TabsTrigger value="summary" className="justify-start">
              Summary
            </TabsTrigger>
            <TabsTrigger value="runs" className="justify-start">
              Runs
            </TabsTrigger>
            <TabsTrigger value="diagnostics" className="justify-start">
              Diagnostics
            </TabsTrigger>
            <TabsTrigger value="staged" className="justify-start">
              Staged
            </TabsTrigger>
            <TabsTrigger value="settings" className="justify-start">
              Settings
            </TabsTrigger>
          </TabsList>
          <Button onClick={handleSync} disabled={syncing}>
            {syncing ? 'Syncing…' : 'Sync now'}
          </Button>
          {syncError && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{syncError}</AlertDescription>
            </Alert>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <TabsContent value="accounts" className="mt-0">
            {loadingAccounts ? (
              <div className="text-muted-foreground flex items-center gap-2 text-sm">
                <Loader2 className="h-4 w-4 animate-spin" />
                Loading accounts…
              </div>
            ) : (
              <AccountMapTable
                api={api}
                sfAccounts={sfAccounts}
                wfAccounts={wfAccounts}
                mappings={config.mappings}
                onChange={persistMappings}
                onAccountCreated={(account) => setWfAccounts((prev) => [...prev, account])}
              />
            )}
          </TabsContent>
          <TabsContent value="summary" className="mt-0">
            {lastRun ? (
              <SyncSummary run={lastRun} />
            ) : (
              <p className="text-muted-foreground text-sm">Run a sync to see results.</p>
            )}
          </TabsContent>
          <TabsContent value="runs" className="mt-0">
            <HistoryList runs={history} />
          </TabsContent>
          <TabsContent value="diagnostics" className="mt-0">
            <DiagnosticLog api={api} />
          </TabsContent>
          <TabsContent value="staged" className="mt-0">
            <StagedTransactionsList
              key={lastRun?.finishedAt ?? 'initial'}
              api={api}
              cashAccountIds={cashAccountIdsFrom(
                config.mappings,
                (id) => wfAccounts.find((a) => a.id === id)?.accountType,
              )}
              cardAccountIds={cardAccountIdsFrom(
                config.mappings,
                (id) => wfAccounts.find((a) => a.id === id)?.accountType,
              )}
              paymentKeywords={config.paymentKeywords}
              transferKeywords={config.transferKeywords}
              wfAccounts={wfAccounts}
            />
          </TabsContent>
          <TabsContent value="settings" className="mt-0">
            <SettingsPanel
              api={api}
              baseUrl={config.baseUrl}
              lookbackDays={config.lookbackDays}
              onLookbackDaysChange={persistLookbackDays}
              paymentKeywords={config.paymentKeywords}
              onPaymentKeywordsChange={persistPaymentKeywords}
              transferKeywords={config.transferKeywords}
              onTransferKeywordsChange={persistTransferKeywords}
              onDisconnected={loadConfig}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}
