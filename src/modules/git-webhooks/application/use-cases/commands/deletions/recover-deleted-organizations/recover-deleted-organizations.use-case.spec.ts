import { describe, expect, it, vi } from 'vitest';

import { OrganizationDeletion } from '../../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { DeletedOrganizationPage } from '../../../../models/deletions/deleted-organization-page.model.js';
import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import type { OrganizationDeletionStatesSource } from '../../../../ports/outbound/organizations/deletions/organization-deletion-states-source.port.js';
import type { StopReconciliationReporter } from '../../../../ports/outbound/reports/deletions/stop-reconciliation-reporter.port.js';
import { ApplyOrganizationDeletionEvent } from '../apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { atelierNord, InMemoryOrganizationDeletions } from '../organization-deletion.fixture.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const deletedAt = new Date('2026-11-20T03:00:00Z');
const deleteAt = new Date('2027-01-01T10:00:00Z');
const newerDeleteAt = new Date('2027-01-15T10:00:00Z');
const start = new Date('2026-12-02T12:00:00Z');

/** Stopped organizations of the reconciliation cases, in ascending id order. */
const stopped = Array.from(
  { length: 8 },
  (_, index) => `019a5f41-0000-7000-8000-${String(index + 1).padStart(12, '0')}`,
);

function setup(pages: readonly (DeletedOrganizationPage | 'cursor-rejected')[] = []) {
  const work = new InMemoryOrganizationDeletions();
  const page = vi.fn<DeletedOrganizationsSource['page']>();
  for (const item of pages) page.mockResolvedValueOnce(item);
  page.mockResolvedValue({ items: [], nextCursor: null });
  const pending = vi
    .fn<OrganizationDeletionStatesSource['page']>()
    .mockResolvedValue({ items: [], nextCursor: null });
  const lookup = vi
    .fn<OrganizationDeletionStatesSource['lookup']>()
    .mockResolvedValue({ items: [], unknown: [] });
  const clock = { now: start };
  const reports = {
    released: vi.fn<StopReconciliationReporter['released']>(),
    unknown: vi.fn<StopReconciliationReporter['unknown']>(),
    unavailable: vi.fn<StopReconciliationReporter['unavailable']>(),
  };
  const recover = new RecoverDeletedOrganizations(
    work,
    { page },
    { page: pending, lookup },
    () => clock.now,
    reports,
  );
  const run = () => recover.execute(new AbortController().signal);
  const stop = (organizationId: string, sequence: number, at: Date = deleteAt) => {
    const [, next] = OrganizationDeletion.initial(organizationId).schedule(sequence, at);
    work.states.set(organizationId, next);
  };
  const snapshot = (organizationId: string) => work.states.get(organizationId)?.snapshot;
  return { work, page, pending, lookup, clock, run, reports, stop, snapshot };
}

const notReconciled = {
  reconciliation: 'not-run',
  scheduled: 0,
  released: [],
  rescheduled: 0,
  fenced: 0,
} as const;

describe('RecoverDeletedOrganizations', () => {
  it('records each listed tombstone with its fence and erasure, storing the cursor between pages', async () => {
    const { work, page, run } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: 'cursor-1' },
      { items: [{ organizationId: studioPivot, deletedAt }], nextCursor: null },
    ]);

    await expect(run()).resolves.toEqual({
      resumed: 0,
      pages: 2,
      recorded: 2,
      reconciliation: 'complete',
      scheduled: 0,
      released: [],
      rescheduled: 0,
      fenced: 0,
    });
    expect(page.mock.calls).toEqual([[null], ['cursor-1']]);
    expect(work.recovery).toEqual({
      cursor: 'cursor-1',
      lastFullScanAt: start,
      fullScanStartedAt: null,
    });
    expect(work.erasures).toEqual([
      { organizationId: atelierNord, attempt: null },
      { organizationId: studioPivot, attempt: null },
    ]);
    expect(work.fences).toEqual([
      { organizationId: atelierNord, retire: true },
      { organizationId: studioPivot, retire: true },
    ]);
    expect(work.states.get(atelierNord)?.snapshot).toMatchObject({
      deletedAt,
      webhooksStopped: true,
    });
  });

  it('goes on from the stored cursor, reading the last page again without recording anything twice', async () => {
    const { work, page, clock, run } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
    ]);
    work.recovery = { cursor: 'cursor-1', lastFullScanAt: start, fullScanStartedAt: null };

    await run();
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ pages: 1, recorded: 0 });
    expect(page.mock.calls).toEqual([['cursor-1'], ['cursor-1']]);
    expect(work.fences).toHaveLength(1);
  });

  it('scans the export from its first page again once a day, over several runs if needed', async () => {
    const lastScan = new Date('2026-12-01T11:00:00Z');
    const pages = Array.from({ length: 21 }, (_, index) => ({
      items: [],
      nextCursor: index === 20 ? null : `scan-${String(index + 1)}`,
    }));
    const { work, page, clock, run } = setup(pages);
    work.recovery = { cursor: 'tail', lastFullScanAt: lastScan, fullScanStartedAt: null };

    await expect(run()).resolves.toMatchObject({ pages: 20 });
    expect(page.mock.calls[0]).toEqual([null]);
    expect(work.recovery).toEqual({
      cursor: 'scan-20',
      lastFullScanAt: lastScan,
      fullScanStartedAt: start,
    });

    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ pages: 1 });
    expect(page.mock.calls.at(-1)).toEqual(['scan-20']);
    expect(work.recovery).toEqual({
      cursor: 'scan-20',
      lastFullScanAt: start,
      fullScanStartedAt: null,
    });
  });

  it('starts from the first page when organization-service rejects the stored cursor', async () => {
    const { work, page, run } = setup([
      'cursor-rejected',
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
    ]);
    work.recovery = { cursor: 'stale', lastFullScanAt: start, fullScanStartedAt: null };

    // The rejected cursor starts a full scan, which reconciles the stops at its end.
    await expect(run()).resolves.toEqual({
      resumed: 0,
      pages: 2,
      recorded: 1,
      ...notReconciled,
      reconciliation: 'complete',
    });
    expect(page.mock.calls).toEqual([['stale'], [null]]);
    expect(work.recovery).toEqual({ cursor: null, lastFullScanAt: start, fullScanStartedAt: null });
  });

  it('resumes an unfinished erasure whose jobs stopped, spacing the next checks', async () => {
    const { work, page, clock, run } = setup();
    work.recovery = { cursor: 'tail', lastFullScanAt: start, fullScanStartedAt: null };
    await new ApplyOrganizationDeletionEvent(work).execute({
      kind: 'deleted',
      organizationId: atelierNord,
      deletionSequence: 2,
      occurredAt: deletedAt,
      deleteAt: null,
    });
    work.running.add(atelierNord);

    // The first erasure job is still alive: only the next check moves.
    await expect(run()).resolves.toMatchObject({ resumed: 0 });
    expect(work.states.get(atelierNord)?.snapshot).toMatchObject({
      erasureAttempts: 0,
      nextErasureAttemptAt: new Date('2026-12-02T12:10:00Z'),
    });

    // The queue gave up on it: a new attempt, then nothing until its check is due.
    work.running.delete(atelierNord);
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ resumed: 1 });
    expect(work.erasures).toEqual([
      { organizationId: atelierNord, attempt: null },
      { organizationId: atelierNord, attempt: 1 },
    ]);
    clock.now = new Date('2026-12-02T12:15:00Z');
    await expect(run()).resolves.toMatchObject({ resumed: 0 });
    clock.now = new Date('2026-12-02T12:20:00Z');
    await expect(run()).resolves.toMatchObject({ resumed: 1 });
    expect(work.states.get(atelierNord)?.snapshot).toMatchObject({
      erasureAttempts: 2,
      nextErasureAttemptAt: new Date('2026-12-02T12:40:00Z'),
    });
    // The export is read after the erasures, whatever its cursor.
    expect(page).toHaveBeenCalledTimes(4);
  });

  it('keeps the erasure attempts and their backoff when a page lists a recorded tombstone again', async () => {
    const listed = { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null };
    const { work, clock, run } = setup([listed, listed, listed]);
    work.recovery = { cursor: 'tail', lastFullScanAt: start, fullScanStartedAt: null };
    await run();
    work.erasures.length = 0;
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ resumed: 1, recorded: 0 });
    const resumed = work.states.get(atelierNord)?.snapshot;

    clock.now = new Date('2026-12-02T12:15:00Z');
    await expect(run()).resolves.toMatchObject({ resumed: 0, recorded: 0 });
    expect(work.states.get(atelierNord)?.snapshot).toEqual(resumed);
    expect(work.erasures).toEqual([{ organizationId: atelierNord, attempt: 1 }]);
  });

  it('keeps the stored state of a page whose read failed', async () => {
    const { work, page, run } = setup();
    work.recovery = { cursor: 'cursor-1', lastFullScanAt: start, fullScanStartedAt: null };
    page.mockReset();
    page.mockRejectedValue(new Error('The deleted organizations export is unavailable.'));

    await expect(run()).rejects.toThrow('The deleted organizations export is unavailable.');
    expect(work.recovery.cursor).toBe('cursor-1');
  });

  it('applies each newer scheduling of the pending export, paged to its end, as a missed scheduling', async () => {
    const { work, pending, lookup, run, stop, snapshot } = setup([{ items: [], nextCursor: null }]);
    stop(studioPivot, 4);
    pending
      .mockResolvedValueOnce({
        items: [{ organizationId: atelierNord, deletionSequence: 1, deleteAt }],
        nextCursor: 'pending-1',
      })
      .mockResolvedValueOnce({
        items: [{ organizationId: studioPivot, deletionSequence: 4, deleteAt: newerDeleteAt }],
        nextCursor: null,
      });

    await expect(run()).resolves.toMatchObject({ reconciliation: 'complete', scheduled: 1 });
    expect(pending.mock.calls).toEqual([[null], ['pending-1']]);
    expect(snapshot(atelierNord)).toMatchObject({
      appliedSequence: 1,
      webhooksStopped: true,
      stopDeleteAt: deleteAt,
    });
    expect(work.fences).toEqual([{ organizationId: atelierNord, retire: false }]);
    // An equal sequence is stale: the stop keeps its deleteAt.
    expect(snapshot(studioPivot)).toMatchObject({ appliedSequence: 4, stopDeleteAt: deleteAt });
    // Both are listed: neither is looked up.
    expect(lookup).not.toHaveBeenCalled();
    // A later cancellation of an older deletion is stale.
    await expect(
      new ApplyOrganizationDeletionEvent(work).execute({
        kind: 'cancelled',
        organizationId: atelierNord,
        deletionSequence: 1,
        occurredAt: start,
        deleteAt: null,
      }),
    ).resolves.toMatchObject({ outcome: 'stale' });
  });

  it('applies each state lookup answer to an unlisted stop against the sequence held', async () => {
    const { lookup, run, reports, stop, snapshot } = setup([{ items: [], nextCursor: null }]);
    const [active, older, pendingNewer, pendingEqual, deletedFinal, unknown, missing, deletedNull] =
      stopped as [string, string, string, string, string, string, string, string];
    for (const organizationId of stopped) stop(organizationId, 3);
    lookup.mockResolvedValueOnce({
      items: [
        { organizationId: active, state: { status: 'active', sequence: 3 } },
        { organizationId: older, state: { status: 'active', sequence: 2 } },
        {
          organizationId: pendingNewer,
          state: { status: 'pending-deletion', sequence: 5, deleteAt: newerDeleteAt },
        },
        {
          organizationId: pendingEqual,
          state: { status: 'pending-deletion', sequence: 3, deleteAt: newerDeleteAt },
        },
        { organizationId: deletedFinal, state: { status: 'deleted', sequence: 4 } },
        { organizationId: deletedNull, state: { status: 'deleted', sequence: null } },
      ],
      unknown: [unknown],
    });

    await expect(run()).resolves.toMatchObject({
      reconciliation: 'complete',
      released: [active],
      rescheduled: 1,
      fenced: 2,
    });
    expect(lookup.mock.calls).toEqual([[stopped]]);
    expect(snapshot(active)).toMatchObject({ appliedSequence: 3, webhooksStopped: false });
    expect(reports.released).toHaveBeenCalledExactlyOnceWith(active);
    for (const kept of [older, pendingEqual, unknown, missing]) {
      expect(snapshot(kept)).toMatchObject({
        appliedSequence: 3,
        webhooksStopped: true,
        stopDeleteAt: deleteAt,
        finalDeletionObserved: false,
      });
    }
    expect(snapshot(pendingNewer)).toMatchObject({
      appliedSequence: 5,
      webhooksStopped: true,
      stopDeleteAt: newerDeleteAt,
    });
    expect(snapshot(deletedFinal)).toMatchObject({
      webhooksStopped: true,
      finalDeletionObserved: true,
      finalDeletionSequence: 4,
      deletedAt: null,
    });
    expect(snapshot(deletedNull)).toMatchObject({
      finalDeletionObserved: true,
      finalDeletionSequence: null,
    });
    expect(reports.unknown).toHaveBeenCalledExactlyOnceWith(unknown);
    expect(reports.unavailable).not.toHaveBeenCalled();
  });

  it('decides in the transaction against the state held then, so an event applied meanwhile wins', async () => {
    const { work, lookup, run, stop, snapshot } = setup([{ items: [], nextCursor: null }]);
    stop(atelierNord, 3);
    lookup.mockImplementationOnce(async () => {
      // A newer scheduling commits between the read and the transaction that applies it.
      await new ApplyOrganizationDeletionEvent(work).execute({
        kind: 'scheduled',
        organizationId: atelierNord,
        deletionSequence: 5,
        occurredAt: start,
        deleteAt: newerDeleteAt,
      });
      return {
        items: [{ organizationId: atelierNord, state: { status: 'active', sequence: 4 } }],
        unknown: [],
      };
    });

    await expect(run()).resolves.toMatchObject({ released: [] });
    expect(snapshot(atelierNord)).toMatchObject({ appliedSequence: 5, webhooksStopped: true });
  });

  it('confirms the unlisted stops 100 at a time, those without a recorded deleteAt included', async () => {
    const { work, pending, lookup, run } = setup([{ items: [], nextCursor: null }]);
    const many = Array.from(
      { length: 150 },
      (_, index) => `019a5f42-0000-7000-8000-${String(index).padStart(12, '0')}`,
    );
    for (const organizationId of many) {
      const [, next] = OrganizationDeletion.initial(organizationId).schedule(1, deleteAt);
      // Half of them were stopped before the deleteAt of a stop was recorded.
      work.states.set(
        organizationId,
        many.indexOf(organizationId) % 2 === 0
          ? OrganizationDeletion.restore({ ...next.snapshot, stopDeleteAt: null })
          : next,
      );
    }
    pending.mockResolvedValueOnce({
      items: [{ organizationId: many[0] ?? '', deletionSequence: 1, deleteAt }],
      nextCursor: null,
    });
    lookup.mockImplementation((organizationIds) =>
      Promise.resolve({
        items: organizationIds.map((organizationId) => ({
          organizationId,
          state: { status: 'active' as const, sequence: 2 },
        })),
        unknown: [],
      }),
    );

    const output = await run();

    expect(lookup.mock.calls.map(([ids]) => ids.length)).toEqual([100, 49]);
    expect(lookup.mock.calls.flatMap(([ids]) => ids)).toEqual(many.slice(1));
    expect(output.released).toHaveLength(149);
    expect(work.states.get(many[0] ?? '')?.snapshot.webhooksStopped).toBe(true);
  });

  it('keeps every stop and the generation pending when the pending export is unavailable, then completes it on the next run', async () => {
    const { work, pending, lookup, clock, run, reports, stop, snapshot } = setup([
      { items: [], nextCursor: null },
    ]);
    stop(atelierNord, 3);
    pending
      .mockResolvedValueOnce({
        items: [{ organizationId: studioPivot, deletionSequence: 2, deleteAt }],
        nextCursor: 'pending-1',
      })
      .mockRejectedValueOnce(
        new Error('The pending organization deletions export is unavailable.'),
      );

    await expect(run()).resolves.toMatchObject({ reconciliation: 'failed', scheduled: 1 });
    // Step 2 never runs on a partial export.
    expect(lookup).not.toHaveBeenCalled();
    expect(snapshot(atelierNord)).toMatchObject({ webhooksStopped: true });
    expect(reports.unavailable).toHaveBeenCalledExactlyOnceWith('pending-deletions');
    // The end of the scan is stored; the generation stays pending at its cursor.
    expect(work.recovery).toEqual({ cursor: null, lastFullScanAt: start, fullScanStartedAt: null });
    expect(work.reconciliation).toEqual({
      requested: 1,
      completed: 0,
      due: false,
      listing: 1,
      cursor: 'pending-1',
      exportComplete: false,
      stopCursor: null,
    });

    // The next run, without a new full scan, goes on from the stored cursor and completes.
    lookup.mockResolvedValueOnce({
      items: [{ organizationId: atelierNord, state: { status: 'active', sequence: 4 } }],
      unknown: [],
    });
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({
      pages: 1,
      reconciliation: 'complete',
      released: [atelierNord],
    });
    expect(pending.mock.calls).toEqual([[null], ['pending-1'], ['pending-1']]);
    // The organization listed by the first run is not looked up.
    expect(lookup.mock.calls).toEqual([[[atelierNord]]]);
    expect(work.reconciliation).toMatchObject({ requested: 1, completed: 1 });
    await expect(run()).resolves.toMatchObject(notReconciled);
  });

  it('resumes step 2 after the last committed batch when the state lookup fails', async () => {
    const { work, lookup, clock, run, reports, snapshot } = setup([
      { items: [], nextCursor: null },
    ]);
    const many = Array.from(
      { length: 101 },
      (_, index) => `019a5f43-0000-7000-8000-${String(index).padStart(12, '0')}`,
    );
    for (const organizationId of many) {
      work.states.set(
        organizationId,
        OrganizationDeletion.initial(organizationId).schedule(1, deleteAt)[1],
      );
    }
    lookup
      .mockResolvedValueOnce({
        items: [{ organizationId: many[0] ?? '', state: { status: 'active', sequence: 2 } }],
        unknown: [],
      })
      .mockRejectedValueOnce(new Error('The organization deletion states lookup is unavailable.'));

    await expect(run()).resolves.toMatchObject({ reconciliation: 'failed', released: [many[0]] });
    expect(snapshot(many[100] ?? '')).toMatchObject({ webhooksStopped: true });
    expect(reports.unavailable).toHaveBeenCalledExactlyOnceWith('deletion-states');
    expect(work.reconciliation).toMatchObject({
      requested: 1,
      completed: 0,
      exportComplete: true,
      stopCursor: many[99],
    });

    lookup.mockResolvedValueOnce({
      items: [{ organizationId: many[100] ?? '', state: { status: 'active', sequence: 2 } }],
      unknown: [],
    });
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({
      reconciliation: 'complete',
      released: [many[100]],
    });
    // The retry starts after the batch the first run committed.
    expect(lookup.mock.calls.at(-1)).toEqual([[many[100]]]);
    expect(work.reconciliation).toMatchObject({ requested: 1, completed: 1, stopCursor: null });
  });

  it('bounds step 2 per run and goes on from its cursor past early unknown and unchanged stops', async () => {
    const { work, lookup, clock, run } = setup([{ items: [], nextCursor: null }]);
    const many = Array.from(
      { length: 2050 },
      (_, index) => `019a5f45-0000-7000-8000-${String(index).padStart(12, '0')}`,
    );
    for (const organizationId of many) {
      work.states.set(
        organizationId,
        OrganizationDeletion.initial(organizationId).schedule(1, deleteAt)[1],
      );
    }
    lookup.mockImplementation((organizationIds) =>
      Promise.resolve(
        organizationIds.includes(many[2049] ?? '')
          ? {
              items: [
                { organizationId: many[2049] ?? '', state: { status: 'active', sequence: 2 } },
              ],
              unknown: [],
            }
          : {
              // The early stops are unknown or still pending at the same sequence: all kept.
              items: organizationIds.slice(50).map((organizationId) => ({
                organizationId,
                state: { status: 'pending-deletion' as const, sequence: 1, deleteAt },
              })),
              unknown: organizationIds.slice(0, 50),
            },
      ),
    );

    await expect(run()).resolves.toMatchObject({ reconciliation: 'in-progress', released: [] });
    expect(lookup).toHaveBeenCalledTimes(20);
    expect(work.reconciliation).toMatchObject({ completed: 0, stopCursor: many[1999] });

    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({
      reconciliation: 'complete',
      released: [many[2049]],
    });
    expect(lookup.mock.calls.slice(20).map(([ids]) => [ids[0], ids.length])).toEqual([
      [many[2000], 50],
    ]);
    expect(work.reconciliation).toMatchObject({ requested: 1, completed: 1 });
  });

  it('walks an export longer than a run over several runs, confirming the stops only at its end', async () => {
    const { work, pending, lookup, clock, run, stop, snapshot } = setup([
      { items: [], nextCursor: null },
    ]);
    const listed = Array.from(
      { length: 25 },
      (_, index) => `019a5f44-0000-7000-8000-${String(index).padStart(12, '0')}`,
    );
    for (const organizationId of [...listed, atelierNord]) stop(organizationId, 1);
    pending.mockImplementation((cursor) => {
      const index = cursor === null ? 0 : Number(cursor);
      return Promise.resolve({
        items: [{ organizationId: listed[index] ?? '', deletionSequence: 2, deleteAt }],
        nextCursor: index === 24 ? null : String(index + 1),
      });
    });

    await expect(run()).resolves.toMatchObject({ reconciliation: 'in-progress', scheduled: 20 });
    expect(pending).toHaveBeenCalledTimes(20);
    expect(lookup).not.toHaveBeenCalled();
    expect(work.reconciliation).toMatchObject({ cursor: '20', exportComplete: false });

    // A day later, a new full scan marks the next generation due without resetting this walk.
    clock.now = new Date('2026-12-03T12:00:00Z');
    await expect(run()).resolves.toMatchObject({ reconciliation: 'complete', scheduled: 5 });
    expect(pending.mock.calls.at(20)).toEqual(['20']);
    // Only the stop no page of this walk listed is looked up.
    expect(lookup.mock.calls).toEqual([[[atelierNord]]]);
    expect(snapshot(listed[24] ?? '')).toMatchObject({ appliedSequence: 2, webhooksStopped: true });
    // The generation due starts once this one completed, with a new walk from the first page.
    expect(work.reconciliation).toEqual({
      requested: 2,
      completed: 1,
      due: false,
      listing: 2,
      cursor: null,
      exportComplete: false,
      stopCursor: null,
    });
    clock.now = new Date('2026-12-03T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ reconciliation: 'in-progress' });
    expect(pending.mock.calls.at(25)).toEqual([null]);
  });

  it('starts a new walk, whose marks alone count, when organization-service rejects the stored cursor', async () => {
    const { work, pending, lookup, clock, run, stop } = setup([{ items: [], nextCursor: null }]);
    stop(studioPivot, 1);
    pending
      .mockResolvedValueOnce({
        items: [{ organizationId: studioPivot, deletionSequence: 1, deleteAt }],
        nextCursor: 'expired',
      })
      .mockRejectedValueOnce(
        new Error('The pending organization deletions export is unavailable.'),
      );
    await run();
    expect(work.reconciliation).toMatchObject({ listing: 1, cursor: 'expired', completed: 0 });
    expect(work.listed.get(studioPivot)).toBe(1);

    // The new walk no longer lists the organization: step 2 confirms it.
    pending.mockResolvedValueOnce('cursor-rejected');
    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ reconciliation: 'complete' });
    expect(pending.mock.calls.slice(2)).toEqual([['expired'], [null]]);
    expect(lookup.mock.calls).toEqual([[[studioPivot]]]);
    expect(work.reconciliation).toMatchObject({ listing: 2, completed: 1 });
  });

  it('stops without writing when an overlapping run moved the stored progress', async () => {
    const { work, pending, lookup, run } = setup([{ items: [], nextCursor: null }]);
    pending.mockImplementationOnce(() => {
      // An overlapping run of the same generation stored a later cursor meanwhile.
      work.reconciliation = { ...work.reconciliation, cursor: 'later' };
      return Promise.resolve({ items: [], nextCursor: null });
    });

    await expect(run()).resolves.toMatchObject({ reconciliation: 'in-progress' });
    expect(lookup).not.toHaveBeenCalled();
    expect(work.reconciliation).toMatchObject({
      requested: 1,
      completed: 0,
      cursor: 'later',
      exportComplete: false,
    });
  });

  it('reconciles nothing while no generation is pending', async () => {
    const incremental = setup([{ items: [], nextCursor: null }]);
    incremental.work.recovery = { cursor: 'tail', lastFullScanAt: start, fullScanStartedAt: null };
    incremental.stop(atelierNord, 1);
    await expect(incremental.run()).resolves.toMatchObject(notReconciled);

    const unfinished = setup(
      Array.from({ length: 20 }, (_, index) => ({
        items: [],
        nextCursor: `scan-${String(index + 1)}`,
      })),
    );
    unfinished.stop(atelierNord, 1);
    await expect(unfinished.run()).resolves.toMatchObject({ pages: 20, ...notReconciled });
    expect(unfinished.work.recovery.fullScanStartedAt).toEqual(start);

    for (const { pending, lookup } of [incremental, unfinished]) {
      expect(pending).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it('reconciles after the tombstones, never looking up an organization the scan found deleted', async () => {
    const { lookup, run, stop, snapshot } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
    ]);
    stop(atelierNord, 1);

    await expect(run()).resolves.toMatchObject({ recorded: 1, reconciliation: 'complete' });
    expect(lookup).not.toHaveBeenCalled();
    expect(snapshot(atelierNord)).toMatchObject({ webhooksStopped: true, deletedAt });
  });

  it('still records the tombstone of an organization fenced by an earlier reconciliation', async () => {
    const { work, lookup, clock, run, stop, snapshot } = setup([
      { items: [], nextCursor: null },
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null },
    ]);
    stop(atelierNord, 1);
    lookup.mockResolvedValueOnce({
      items: [{ organizationId: atelierNord, state: { status: 'deleted', sequence: null } }],
      unknown: [],
    });
    await expect(run()).resolves.toMatchObject({ fenced: 1 });

    clock.now = new Date('2026-12-02T12:10:00Z');
    await expect(run()).resolves.toMatchObject({ recorded: 1 });
    expect(snapshot(atelierNord)).toMatchObject({ finalDeletionObserved: true, deletedAt });
    expect(work.erasures).toEqual([{ organizationId: atelierNord, attempt: null }]);
    expect(work.fences.at(-1)).toEqual({ organizationId: atelierNord, retire: true });
  });

  it('reports each committed release at once, even when a later one of the batch fails', async () => {
    const { work, lookup, run, reports, stop } = setup([{ items: [], nextCursor: null }]);
    stop(atelierNord, 1);
    stop(studioPivot, 1);
    lookup.mockResolvedValueOnce({
      items: [atelierNord, studioPivot].map((organizationId) => ({
        organizationId,
        state: { status: 'active' as const, sequence: 2 },
      })),
      unknown: [],
    });
    const inTenant = work.inTenant.bind(work);
    vi.spyOn(work, 'inTenant').mockImplementation((organizationId, task) =>
      organizationId === studioPivot
        ? Promise.reject(new Error('The connection was lost.'))
        : inTenant(organizationId, task),
    );

    await expect(run()).rejects.toThrow('The connection was lost.');
    expect(reports.released).toHaveBeenCalledExactlyOnceWith(atelierNord);
    expect(work.states.get(atelierNord)?.snapshot.webhooksStopped).toBe(false);
    // The generation stays pending: the next run confirms the other one.
    expect(work.reconciliation).toMatchObject({ requested: 1, completed: 0 });
  });
});
