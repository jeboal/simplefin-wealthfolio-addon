import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { createMockHost } from '../test/mockHost';
import type { SfAccount } from '../lib/simplefin/parse';
import { AccountMapTable } from './AccountMapTable';

function sfAccount(overrides: Partial<SfAccount>): SfAccount {
  return {
    id: 'ACT-1',
    name: 'Checking',
    currency: 'USD',
    balance: '100.00',
    balanceDate: 0,
    orgName: 'Bank A',
    transactions: [],
    holdings: [],
    ...overrides,
  };
}

const CHECKING = sfAccount({ id: 'ACT-1', name: 'Checking', orgName: 'Bank A' });
const SAVINGS = sfAccount({ id: 'ACT-2', name: 'Savings', orgName: 'Bank A' });
const BROKERAGE = sfAccount({ id: 'ACT-3', name: 'Brokerage', orgName: 'Bank B' });

describe('AccountMapTable', () => {
  it('groups accounts under their institution with an account count', async () => {
    const host = createMockHost();
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[CHECKING, SAVINGS, BROKERAGE]}
        wfAccounts={[]}
        mappings={[]}
        onChange={vi.fn()}
        onAccountCreated={vi.fn()}
      />,
    );

    expect(screen.getByRole('button', { name: /bank a.*\(2\)/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /bank b.*\(1\)/i })).toBeInTheDocument();
    expect(screen.getByText('Checking')).toBeInTheDocument();
    expect(screen.getByText('Savings')).toBeInTheDocument();
    expect(screen.getByText('Brokerage')).toBeInTheDocument();
  });

  it('collapses and re-expands an institution group on click', async () => {
    const host = createMockHost();
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[CHECKING, SAVINGS, BROKERAGE]}
        wfAccounts={[]}
        mappings={[]}
        onChange={vi.fn()}
        onAccountCreated={vi.fn()}
      />,
    );

    const bankAToggle = screen.getByRole('button', { name: /bank a.*\(2\)/i });
    expect(bankAToggle).toHaveAttribute('aria-expanded', 'true');

    await userEvent.click(bankAToggle);
    expect(bankAToggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Checking')).not.toBeInTheDocument();
    expect(screen.queryByText('Savings')).not.toBeInTheDocument();
    // Bank B is a separate group and stays expanded.
    expect(screen.getByText('Brokerage')).toBeInTheDocument();

    await userEvent.click(bankAToggle);
    expect(bankAToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Checking')).toBeInTheDocument();
    expect(screen.getByText('Savings')).toBeInTheDocument();
  });

  it('offers only Wealthfolio accounts not mapped to a live SimpleFIN account', async () => {
    const host = createMockHost();
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[CHECKING, SAVINGS]}
        wfAccounts={[
          { id: 'WF-1', name: 'My Checking' },
          { id: 'WF-2', name: 'My Old Savings' },
          { id: 'WF-3', name: 'Spare' },
        ] as never}
        mappings={[
          { sfAccountId: 'ACT-1', wfAccountId: 'WF-1', mode: 'CASH', sfAccountName: 'Checking', orgName: 'Bank A' },
          { sfAccountId: 'ACT-OLD', wfAccountId: 'WF-2', mode: 'CASH', sfAccountName: 'Savings', orgName: 'Bank A' },
        ]}
        onChange={vi.fn()}
        onAccountCreated={vi.fn()}
      />,
    );

    const checkingSelect = screen.getByRole('combobox', { name: /map checking/i });
    expect(within(checkingSelect).getByRole('option', { name: 'My Checking' })).toBeInTheDocument();

    const savingsSelect = screen.getByRole('combobox', { name: /map savings/i });
    expect(within(savingsSelect).queryByRole('option', { name: 'My Checking' })).not.toBeInTheDocument();
    expect(within(savingsSelect).getByRole('option', { name: 'My Old Savings' })).toBeInTheDocument();
    expect(within(savingsSelect).getByRole('option', { name: 'Spare' })).toBeInTheDocument();
  });

  it('moves a Wealthfolio account off a stale mapping when a live SimpleFIN account picks it', async () => {
    const host = createMockHost();
    const onChange = vi.fn();
    const live = { sfAccountId: 'ACT-1', wfAccountId: 'WF-1', mode: 'CASH', sfAccountName: 'Checking', orgName: 'Bank A' } as const;
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[CHECKING, SAVINGS]}
        wfAccounts={[
          { id: 'WF-1', name: 'My Checking' },
          { id: 'WF-2', name: 'My Old Savings' },
        ] as never}
        mappings={[
          live,
          { sfAccountId: 'ACT-OLD', wfAccountId: 'WF-2', mode: 'CASH', sfAccountName: 'Savings', orgName: 'Bank A' },
        ]}
        onChange={onChange}
        onAccountCreated={vi.fn()}
      />,
    );

    await userEvent.selectOptions(screen.getByRole('combobox', { name: /map savings/i }), 'WF-2');

    expect(onChange).toHaveBeenCalledWith([
      live,
      { sfAccountId: 'ACT-2', wfAccountId: 'WF-2', mode: 'CASH', sfAccountName: 'Savings', orgName: 'Bank A' },
    ]);
  });

  it('defaults securities accounts with no returned holdings to Holdings mode', async () => {
    const host = createMockHost();
    const onChange = vi.fn();
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[BROKERAGE]}
        wfAccounts={[{ id: 'WF-SECURITIES', name: 'Brokerage', accountType: 'SECURITIES' }] as never}
        mappings={[]}
        onChange={onChange}
        onAccountCreated={vi.fn()}
      />,
    );

    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: /map brokerage/i }),
      'WF-SECURITIES',
    );

    expect(onChange).toHaveBeenCalledWith([
      {
        sfAccountId: 'ACT-3',
        wfAccountId: 'WF-SECURITIES',
        mode: 'HOLDINGS',
        sfAccountName: 'Brokerage',
        orgName: 'Bank B',
      },
    ]);
  });

  it('lists mappings the Bridge no longer returns and unmaps them', async () => {
    const host = createMockHost();
    const onChange = vi.fn();
    const live = { sfAccountId: 'ACT-1', wfAccountId: 'WF-1', mode: 'CASH', sfAccountName: 'Checking', orgName: 'Bank A' } as const;
    const stale = { sfAccountId: 'ACT-OLD', wfAccountId: 'WF-2', mode: 'CASH', sfAccountName: 'Old Card', orgName: 'Bank C' } as const;
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[CHECKING]}
        wfAccounts={[
          { id: 'WF-1', name: 'My Checking' },
          { id: 'WF-2', name: 'My Card' },
        ] as never}
        mappings={[live, stale]}
        onChange={onChange}
        onAccountCreated={vi.fn()}
      />,
    );

    expect(screen.getByText(/no longer on simplefin bridge/i)).toBeInTheDocument();
    expect(screen.getByText(/old card/i)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /unmap old card/i }));
    expect(onChange).toHaveBeenCalledWith([live]);
  });

  it('shows no stale group when the Bridge returned no accounts at all', async () => {
    const host = createMockHost();
    render(
      <AccountMapTable
        api={host.api}
        sfAccounts={[]}
        wfAccounts={[{ id: 'WF-1', name: 'My Checking' }] as never}
        mappings={[
          { sfAccountId: 'ACT-1', wfAccountId: 'WF-1', mode: 'CASH', sfAccountName: 'Checking', orgName: 'Bank A' },
        ]}
        onChange={vi.fn()}
        onAccountCreated={vi.fn()}
      />,
    );

    expect(screen.queryByText(/no longer on simplefin bridge/i)).not.toBeInTheDocument();
  });
});
