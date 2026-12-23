import type { Account, HostAPI } from '@wealthfolio/addon-sdk';
import { Button, cn, formatAmount, Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@wealthfolio/ui';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Fragment, useState } from 'react';
import type { AccountMapping, SyncMode } from '../lib/storage/config';
import type { SfAccount } from '../lib/simplefin/parse';
import { CreateAccountDialog } from './CreateAccountDialog';
import { nativeSelectClassName } from './nativeSelectStyle';
import { compactCellClassName, compactHeadClassName } from './tableStyle';

const CREATE_OPTION = '__create__';
const COLUMN_COUNT = 5;

/** Groups accounts by institution, preserving first-seen order. */
function groupByInstitution(sfAccounts: SfAccount[]): [string, SfAccount[]][] {
  const groups = new Map<string, SfAccount[]>();
  for (const sfAccount of sfAccounts) {
    const group = groups.get(sfAccount.orgName) ?? [];
    group.push(sfAccount);
    groups.set(sfAccount.orgName, group);
  }
  return [...groups.entries()];
}

export interface AccountMapTableProps {
  api: HostAPI;
  sfAccounts: SfAccount[];
  wfAccounts: Account[];
  mappings: AccountMapping[];
  onChange: (mappings: AccountMapping[]) => void;
  onAccountCreated: (account: Account) => void;
}

function defaultModeFor(sfAccount: SfAccount, wfAccount?: Account): SyncMode {
  if (wfAccount?.accountType === 'SECURITIES') return 'HOLDINGS';
  return sfAccount.holdings.length > 0 ? 'HOLDINGS' : 'CASH';
}

export function AccountMapTable({
  api,
  sfAccounts,
  wfAccounts,
  mappings,
  onChange,
  onAccountCreated,
}: AccountMapTableProps) {
  const [creatingFor, setCreatingFor] = useState<SfAccount | null>(null);
  const [collapsedOrgs, setCollapsedOrgs] = useState<Set<string>>(new Set());

  function toggleOrg(orgName: string) {
    setCollapsedOrgs((prev) => {
      const next = new Set(prev);
      if (next.has(orgName)) {
        next.delete(orgName);
      } else {
        next.add(orgName);
      }
      return next;
    });
  }

  function mappingFor(sfAccountId: string) {
    return mappings.find((m) => m.sfAccountId === sfAccountId);
  }

  // Re-adding a connection on the Bridge issues new account ids, leaving the
  // old mappings with no row of their own. They are listed separately so they
  // can be cleared. An empty account list means the Bridge fetch itself
  // failed, not that every account vanished, so nothing is flagged then.
  const liveIds = new Set(sfAccounts.map((a) => a.id));
  const staleMappings =
    sfAccounts.length > 0 ? mappings.filter((m) => !liveIds.has(m.sfAccountId)) : [];

  /**
   * A Wealthfolio account mapped to a different live SimpleFIN account is not a
   * valid target. One held only by a stale mapping is — that is how a re-added
   * connection gets re-linked.
   */
  function availableWfAccounts(sfAccountId: string) {
    const takenElsewhere = new Set(
      mappings
        .filter((m) => m.sfAccountId !== sfAccountId && !staleMappings.includes(m))
        .map((m) => m.wfAccountId),
    );
    return wfAccounts.filter((a) => !takenElsewhere.has(a.id));
  }

  function wfAccountName(wfAccountId: string) {
    return wfAccounts.find((a) => a.id === wfAccountId)?.name ?? wfAccountId;
  }

  function upsertMapping(sfAccount: SfAccount, wfAccountId: string, createdAccount?: Account) {
    const existing = mappingFor(sfAccount.id);
    const wfAccount = createdAccount ?? wfAccounts.find((account) => account.id === wfAccountId);
    const next: AccountMapping = {
      sfAccountId: sfAccount.id,
      wfAccountId,
      mode: existing?.mode ?? defaultModeFor(sfAccount, wfAccount),
      sfAccountName: sfAccount.name,
      orgName: sfAccount.orgName,
    };
    // A Wealthfolio account receives from one SimpleFIN account at a time, so
    // picking one held by a stale mapping moves it here.
    onChange([
      ...mappings.filter((m) => m.sfAccountId !== sfAccount.id && m.wfAccountId !== wfAccountId),
      next,
    ]);
  }

  function handleSelectChange(sfAccount: SfAccount, value: string) {
    if (value === CREATE_OPTION) {
      setCreatingFor(sfAccount);
      return;
    }
    if (value === '') {
      onChange(mappings.filter((m) => m.sfAccountId !== sfAccount.id));
      return;
    }
    upsertMapping(sfAccount, value);
  }

  function handleModeChange(sfAccount: SfAccount, mode: SyncMode) {
    const existing = mappingFor(sfAccount.id);
    if (!existing) return;
    onChange(mappings.map((m) => (m.sfAccountId === sfAccount.id ? { ...m, mode } : m)));
  }

  function handleAccountCreated(sfAccount: SfAccount, account: Account) {
    onAccountCreated(account);
    upsertMapping(sfAccount, account.id, account);
    setCreatingFor(null);
  }

  return (
    <>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className={compactHeadClassName}>Account</TableHead>
            <TableHead className={compactHeadClassName}>Currency</TableHead>
            <TableHead className={cn(compactHeadClassName, 'text-right')}>Balance</TableHead>
            <TableHead className={compactHeadClassName}>Wealthfolio account</TableHead>
            <TableHead className={compactHeadClassName}>Sync mode</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {groupByInstitution(sfAccounts).map(([orgName, accounts]) => {
            const collapsed = collapsedOrgs.has(orgName);
            return (
              <Fragment key={orgName}>
                <TableRow>
                  <TableCell className={compactCellClassName} colSpan={COLUMN_COUNT}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2 text-left font-medium"
                      aria-expanded={!collapsed}
                      onClick={() => toggleOrg(orgName)}
                    >
                      {collapsed ? (
                        <ChevronRight className="h-4 w-4 shrink-0" />
                      ) : (
                        <ChevronDown className="h-4 w-4 shrink-0" />
                      )}
                      {orgName}
                      <span className="text-muted-foreground font-normal">({accounts.length})</span>
                    </button>
                  </TableCell>
                </TableRow>
                {!collapsed &&
                  accounts.map((sfAccount) => {
                    const mapping = mappingFor(sfAccount.id);
                    return (
                      <TableRow key={sfAccount.id}>
                        <TableCell className={cn(compactCellClassName, 'pl-9')}>{sfAccount.name}</TableCell>
                        <TableCell className={compactCellClassName}>{sfAccount.currency}</TableCell>
                        <TableCell className={cn(compactCellClassName, 'text-right tabular-nums')}>
                          {formatAmount(sfAccount.balance, sfAccount.currency)}
                        </TableCell>
                        <TableCell className={compactCellClassName}>
                          <select
                            aria-label={`Map ${sfAccount.name}`}
                            className={nativeSelectClassName}
                            value={mapping?.wfAccountId ?? ''}
                            onChange={(e) => handleSelectChange(sfAccount, e.target.value)}
                          >
                            <option value="">Unmapped</option>
                            {availableWfAccounts(sfAccount.id).map((wfAccount) => (
                              <option key={wfAccount.id} value={wfAccount.id}>
                                {wfAccount.name}
                              </option>
                            ))}
                            <option value={CREATE_OPTION}>+ Create new account…</option>
                          </select>
                        </TableCell>
                        <TableCell className={compactCellClassName}>
                          <select
                            aria-label={`Sync mode for ${sfAccount.name}`}
                            className={nativeSelectClassName}
                            value={mapping?.mode ?? defaultModeFor(sfAccount)}
                            onChange={(e) => handleModeChange(sfAccount, e.target.value as SyncMode)}
                            disabled={!mapping}
                          >
                            <option value="CASH">Cash</option>
                            <option value="HOLDINGS">Holdings</option>
                          </select>
                        </TableCell>
                      </TableRow>
                    );
                  })}
              </Fragment>
            );
          })}
          {staleMappings.length > 0 && (
            <TableRow>
              <TableCell className={cn(compactCellClassName, 'font-medium')} colSpan={COLUMN_COUNT}>
                No longer on SimpleFIN Bridge
                <span className="text-muted-foreground font-normal">
                  {' '}
                  — re-map the account above, or unmap it here
                </span>
              </TableCell>
            </TableRow>
          )}
          {staleMappings.map((m) => (
            <TableRow key={m.sfAccountId}>
              <TableCell className={cn(compactCellClassName, 'pl-9')} colSpan={3}>
                {m.sfAccountName}
                <span className="text-muted-foreground"> ({m.orgName})</span>
              </TableCell>
              <TableCell className={compactCellClassName}>{wfAccountName(m.wfAccountId)}</TableCell>
              <TableCell className={compactCellClassName}>
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={`Unmap ${m.sfAccountName}`}
                  onClick={() => onChange(mappings.filter((other) => other.sfAccountId !== m.sfAccountId))}
                >
                  Unmap
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {creatingFor && (
        <CreateAccountDialog
          api={api}
          sfAccount={creatingFor}
          onOpenChange={(open) => !open && setCreatingFor(null)}
          onCreated={(account) => handleAccountCreated(creatingFor, account)}
        />
      )}
    </>
  );
}
