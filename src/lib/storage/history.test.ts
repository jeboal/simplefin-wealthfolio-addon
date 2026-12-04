import { describe, expect, it, vi } from 'vitest';
import { createMockHost } from '../../test/mockHost';
import { ADDON_ID } from '../constants';
import { appendRun, HISTORY_LIMIT, HistoryPersistenceError, readHistory } from './history';

const run = (startedAt: string) => ({
  startedAt,
  finishedAt: startedAt,
  accounts: [],
  bridgeErrors: [],
});

describe('history', () => {
  it('returns an empty list when nothing is stored', async () => {
    const host = createMockHost();
    expect(await readHistory(host.api)).toEqual([]);
  });

  it('stores newest first', async () => {
    const host = createMockHost();
    await appendRun(host.api, run('2026-08-01T00:00:00Z'));
    await appendRun(host.api, run('2026-08-02T00:00:00Z'));
    const history = await readHistory(host.api);
    expect(history[0].startedAt).toBe('2026-08-02T00:00:00Z');
  });

  it('caps the number of retained runs', async () => {
    const host = createMockHost();
    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) {
      await appendRun(host.api, run(`2026-08-01T00:00:${String(i).padStart(2, '0')}Z`));
    }
    expect(await readHistory(host.api)).toHaveLength(HISTORY_LIMIT);
  });

  it('trims oldest runs until the Wealthfolio sync payload fits', async () => {
    const host = createMockHost();
    const older = run('o'.repeat(80_000));
    const newer = run('n'.repeat(80_000));
    host.storage.set('simplefin.history', JSON.stringify([newer, older]));
    const current = run('2026-08-03T00:00:00Z');

    await appendRun(host.api, current);

    const history = await readHistory(host.api);
    expect(history.map((entry) => entry.startedAt)).toEqual([
      current.startedAt,
      newer.startedAt,
    ]);

    const value = host.storage.get('simplefin.history');
    expect(value).toBeDefined();
    const syncPayload = JSON.stringify({
      addon_id: ADDON_ID,
      key: 'simplefin.history',
      value,
    });
    expect(new TextEncoder().encode(syncPayload).length).toBeLessThanOrEqual(250_000);
  });

  it('does not discard the current run if it alone exceeds the host limit', async () => {
    const host = createMockHost();
    const current = run('x'.repeat(130_000));

    await expect(appendRun(host.api, current)).rejects.toMatchObject({
      name: 'HistoryPersistenceError',
      message: expect.stringContaining('current sync run requires'),
      diagnosticDetails: {
        phase: 'size',
        historyEntries: 1,
        syncPayloadBytes: expect.any(Number),
        maxSyncPayloadBytes: 250_000,
      },
    });
    expect(host.api.storage.set).not.toHaveBeenCalled();
  });

  it('reports the exact storage write and preserves its request and host error', async () => {
    const host = createMockHost();
    const hostError = Object.assign(new Error('The operation could not be completed.'), {
      code: 'internal_error',
      request: { operation: 'set' },
      response: { code: 'internal_error', detail: 'storage unavailable' },
    });
    host.api.storage.set = vi.fn(async () => {
      throw hostError;
    }) as never;

    const attemptedRun = run('2026-08-01T00:00:00Z');
    const caught: unknown = await appendRun(host.api, attemptedRun).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(HistoryPersistenceError);
    if (!(caught instanceof HistoryPersistenceError)) throw new Error('Expected history persistence error');
    const error = caught;
    expect(error.message).toContain('write sync run history to Wealthfolio storage');
    expect(error.message).toContain('internal_error');
    expect(error.run).toEqual(attemptedRun);
    expect(error.diagnosticDetails).toMatchObject({
      phase: 'write',
      storageKey: 'simplefin.history',
      attemptedRun,
      request: {
        operation: 'api.storage.set',
        key: 'simplefin.history',
        value: JSON.stringify([attemptedRun]),
      },
      serializedBytes: new TextEncoder().encode(JSON.stringify([attemptedRun])).length,
      hostError: {
        code: 'internal_error',
        request: { operation: 'set' },
        response: { code: 'internal_error', detail: 'storage unavailable' },
      },
    });
  });

  it('identifies a history read failure separately from a write failure', async () => {
    const host = createMockHost();
    host.api.storage.get = vi.fn(async () => {
      throw Object.assign(new Error('read rejected'), { code: 'internal_error' });
    }) as never;

    await expect(appendRun(host.api, run('2026-08-01T00:00:00Z'))).rejects.toMatchObject({
      name: 'HistoryPersistenceError',
      diagnosticDetails: {
        phase: 'read',
        request: { operation: 'api.storage.get', key: 'simplefin.history' },
      },
    });
  });
});
