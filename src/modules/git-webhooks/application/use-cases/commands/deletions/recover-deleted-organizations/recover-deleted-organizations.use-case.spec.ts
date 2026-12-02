import { describe, expect, it, vi } from 'vitest';

import { OrganizationDeletion } from '../../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { DeletedOrganizationPage } from '../../../../models/deletions/deleted-organization-page.model.js';
import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import { ApplyOrganizationDeletionEvent } from '../apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { atelierNord, InMemoryOrganizationDeletions } from '../organization-deletion.fixture.js';
import { RecoverDeletedOrganizations } from './recover-deleted-organizations.use-case.js';

const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
const deletedAt = new Date('2026-11-20T03:00:00Z');
const start = new Date('2026-12-02T12:00:00Z');

function setup(pages: readonly (DeletedOrganizationPage | 'cursor-rejected')[] = []) {
  const work = new InMemoryOrganizationDeletions();
  const page = vi.fn<DeletedOrganizationsSource['page']>();
  for (const item of pages) page.mockResolvedValueOnce(item);
  page.mockResolvedValue({ items: [], nextCursor: null });
  const clock = { now: start };
  const releases = { report: vi.fn<(organizationId: string) => void>() };
  const recover = new RecoverDeletedOrganizations(work, { page }, () => clock.now, releases);
  const run = () => recover.execute(new AbortController().signal);
  return { work, page, clock, run, releases };
}

describe('RecoverDeletedOrganizations', () => {
  it('records each listed tombstone with its fence and erasure, storing the cursor between pages', async () => {
    const { work, page, run } = setup([
      { items: [{ organizationId: atelierNord, deletedAt }], nextCursor: 'cursor-1' },
      { items: [{ organizationId: studioPivot, deletedAt }], nextCursor: null },
    ]);

    await expect(run()).resolves.toEqual({ resumed: 0, pages: 2, recorded: 2, released: [] });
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

    await expect(run()).resolves.toEqual({ resumed: 0, pages: 2, recorded: 1, released: [] });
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

  it('accepts the webhooks again at the end of a full scan when their stop outlived its deletion by a day', async () => {
    const { work, run } = setup([{ items: [], nextCursor: null }]);
    const [, expired] = OrganizationDeletion.initial(atelierNord).schedule(
      3,
      new Date('2026-11-30T11:00:00Z'),
    );
    const [, recent] = OrganizationDeletion.initial(studioPivot).schedule(
      1,
      new Date('2026-12-01T13:00:00Z'),
    );
    work.states.set(atelierNord, expired);
    work.states.set(studioPivot, recent);

    await expect(run()).resolves.toEqual({
      resumed: 0,
      pages: 1,
      recorded: 0,
      released: [atelierNord],
    });
    expect(work.states.get(atelierNord)?.snapshot).toMatchObject({
      appliedSequence: 3,
      webhooksStopped: false,
      stopDeleteAt: null,
    });
    expect(work.states.get(studioPivot)?.snapshot).toMatchObject({ webhooksStopped: true });
    expect(work.recovery).toEqual({ cursor: null, lastFullScanAt: start, fullScanStartedAt: null });
  });

  it('dates the release from the start of a full scan begun in an earlier run', async () => {
    const { work, run } = setup([{ items: [], nextCursor: null }]);
    const startedEarlier = new Date('2026-12-01T10:00:00Z');
    work.recovery = { cursor: 'scan-7', lastFullScanAt: null, fullScanStartedAt: startedEarlier };
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(
      1,
      new Date('2026-11-30T11:00:00Z'),
    );
    work.states.set(atelierNord, stopped);

    await expect(run()).resolves.toMatchObject({ released: [] });
    expect(work.states.get(atelierNord)?.snapshot.webhooksStopped).toBe(true);
    expect(work.recovery).toEqual({
      cursor: 'scan-7',
      lastFullScanAt: startedEarlier,
      fullScanStartedAt: null,
    });
  });

  it('releases no stop outside a finished full scan, nor one the scan found deleted', async () => {
    const [, expired] = OrganizationDeletion.initial(atelierNord).schedule(
      1,
      new Date('2026-11-01T09:00:00Z'),
    );
    const incremental = setup([{ items: [], nextCursor: null }]);
    incremental.work.recovery = { cursor: 'tail', lastFullScanAt: start, fullScanStartedAt: null };
    incremental.work.states.set(atelierNord, expired);
    await expect(incremental.run()).resolves.toMatchObject({ released: [] });

    const unfinished = setup(
      Array.from({ length: 20 }, (_, index) => ({
        items: [],
        nextCursor: `scan-${String(index + 1)}`,
      })),
    );
    unfinished.work.states.set(atelierNord, expired);
    await expect(unfinished.run()).resolves.toMatchObject({ pages: 20, released: [] });
    expect(unfinished.work.recovery.fullScanStartedAt).toEqual(start);

    const full = setup([{ items: [{ organizationId: atelierNord, deletedAt }], nextCursor: null }]);
    full.work.states.set(atelierNord, expired);
    await expect(full.run()).resolves.toMatchObject({ recorded: 1, released: [] });
    expect(full.work.states.get(atelierNord)?.snapshot).toMatchObject({
      webhooksStopped: true,
      stopDeleteAt: null,
      deletedAt,
    });
  });

  it('reports each committed release at once, even when a later one of the batch fails', async () => {
    const { work, run, releases } = setup([{ items: [], nextCursor: null }]);
    const [, first] = OrganizationDeletion.initial(atelierNord).schedule(
      1,
      new Date('2026-11-29T10:00:00Z'),
    );
    const [, second] = OrganizationDeletion.initial(studioPivot).schedule(
      1,
      new Date('2026-11-30T10:00:00Z'),
    );
    work.states.set(atelierNord, first);
    work.states.set(studioPivot, second);
    const inTenant = work.inTenant.bind(work);
    vi.spyOn(work, 'inTenant').mockImplementation((organizationId, task) =>
      organizationId === studioPivot
        ? Promise.reject(new Error('The connection was lost.'))
        : inTenant(organizationId, task),
    );

    await expect(run()).rejects.toThrow('The connection was lost.');
    expect(releases.report).toHaveBeenCalledExactlyOnceWith(atelierNord);
    expect(work.states.get(atelierNord)?.snapshot.webhooksStopped).toBe(false);
    // The end of the scan is not stored: the next full scan releases the other one.
    expect(work.recovery.lastFullScanAt).toBeNull();
  });
});
