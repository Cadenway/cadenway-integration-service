import type { StopReconciliationOutcome } from '../../../../../domain/value-objects/deletions/stop-reconciliation-outcome.value-object.js';
import type { PendingOrganizationDeletionPage } from '../../../../models/deletions/pending-organization-deletion-page.model.js';
import type { StopReconciliationProgress } from '../../../../models/deletions/stop-reconciliation-progress.model.js';
import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import type { OrganizationDeletionStatesSource } from '../../../../ports/outbound/organizations/deletions/organization-deletion-states-source.port.js';
import type { StopReconciliationReporter } from '../../../../ports/outbound/reports/deletions/stop-reconciliation-reporter.port.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { RecoverDeletedOrganizationsOutput } from './recover-deleted-organizations.output.js';

/** Pages one run reads at most (100 tombstones each); the next run goes on from the cursor. */
const maxPages = 20;

/** Unfinished erasures one run checks at most. */
const maxResumes = 50;

/** Interval between two full scans of the export from its first page: one day. */
const fullScanIntervalMs = 24 * 60 * 60 * 1000;

/**
 * Pages of the pending deletions export one run reads at most (100 each); the next run goes on
 * from the stored cursor of the same generation.
 */
const maxPendingPagesPerRun = 20;

/** State lookups one run makes at most; the next run goes on from the stored cursor. */
const maxLookupsPerRun = 20;

/** Organizations of one state lookup, the most the operation accepts. */
const lookupBatch = 100;

/** What one reconciliation of the stops did. */
type Reconciliation = Pick<
  RecoverDeletedOrganizationsOutput,
  'reconciliation' | 'scheduled' | 'released' | 'rescheduled' | 'fenced'
>;

/**
 * Recovers what the consumers of the deletion events and the erasure jobs left undone.
 *
 * It first resumes unfinished erasures, whatever the export says: each tombstone whose erasure
 * is not recorded and whose check is due gets a new erasure job when none of its jobs is waiting,
 * retrying or running, as the queue may have given up on the first one; the next check of each is
 * spaced by `OrganizationDeletion.retryErasure`, so one failing erasure does not hold back the
 * others.
 *
 * It then reads `GET /internal/v1/deleted-organizations` of organization-service
 * (`listDeletedOrganizationsInternal`) from its stored cursor. Each tombstone listed is recorded
 * as an `organization.deleted.v1` without sequence, with the same receiver fence and erasure job,
 * in the tenant transaction of its organization; one already recorded changes nothing, its erasure
 * attempts and their backoff included. Once a day a full scan reads the export again from its first
 * page, since a tombstone can sort behind the stored cursor, and a cursor organization-service
 * rejects starts one at once. The state is stored after every page; the last page is read again on
 * the next run, harmlessly. The HTTP reads run outside any transaction, and two overlapping runs
 * record the same tombstones twice, which changes nothing (review of
 * Cadenway/cadenway-integration-service#37).
 *
 * When a full scan reaches the end of the export, storing its end requests, in the same statement,
 * a reconciliation of the stops ("Reconciliation of the stops" of
 * `asyncapi/organization-service.yaml`, `@cadenway/contracts` 0.57.0): a new generation starts at
 * once when none is pending; otherwise one is marked due and starts when the pending one
 * completes, so a long walk is never reset. Every run then works on the pending generation, after
 * the tombstones, until it completes. The consumers of the three events are subscribed before, as
 * the durables exist whenever the recovery is scheduled.
 *
 * 1. The pending deletions export is paged from its stored cursor, at most 20 pages a run, to its
 *    end; each listed organization is marked with the current walk and its scheduling is applied
 *    as a missed `organization.deletion-scheduled.v1` when newer, in one tenant transaction. A
 *    cursor the export rejects starts a new walk from the first page, whose marks alone count.
 * 2. Only once the walk reached the end of the export, every stop it did not list, without
 *    tombstone or fence, is confirmed with the state lookup, 100 organizations a call and at most
 *    20 calls a run, from the last organization confirmed; each answer is applied in the tenant
 *    transaction of its organization, under the deletion lock, against the state held then
 *    (`OrganizationDeletion.reconcileStop`), so an event applied meanwhile wins. The generation
 *    completes when step 2 reaches the last stop.
 *
 * Each page and each batch stores its progress only while the stored progress is still the one
 * the run read, so an overlapping run never erases a newer request nor moves a cursor back. A read
 * that fails, a `404` or `503` included, keeps the stops left, records nothing more and is
 * reported; the generation stays pending and the next run goes on from the stored cursors. An
 * `unknown` organization keeps its stop and is reported as an anomaly. Each release is reported as
 * soon as it commits.
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /**
   * Takes the unit of work of the deletion state, the tombstone export, the reads of the
   * reconciliation, the clock and the reporter of the reconciliation.
   */
  public constructor(
    private readonly work: OrganizationDeletionUnitOfWork,
    private readonly source: DeletedOrganizationsSource,
    private readonly states: OrganizationDeletionStatesSource,
    private readonly now: () => Date,
    private readonly reports: StopReconciliationReporter,
  ) {}
  // #endregion

  // #region Methods
  /** Resumes unfinished erasures, reads the export, then works on a pending reconciliation. */
  public async execute(signal: AbortSignal): Promise<RecoverDeletedOrganizationsOutput> {
    const now = this.now();
    const resumed = await this.resumeErasures(now, signal);
    let state = await this.work.readRecoveryState();
    if (
      state.fullScanStartedAt === null &&
      (state.lastFullScanAt === null ||
        now.getTime() - state.lastFullScanAt.getTime() >= fullScanIntervalMs)
    ) {
      state = { ...state, cursor: null, fullScanStartedAt: now };
    }
    let pages = 0;
    let recorded = 0;
    while (pages < maxPages) {
      signal.throwIfAborted();
      const page = await this.source.page(state.cursor);
      pages += 1;
      if (page === 'cursor-rejected') {
        if (state.cursor === null)
          throw new Error('The deleted organizations export is unavailable.');
        state = { ...state, cursor: null, fullScanStartedAt: state.fullScanStartedAt ?? now };
        await this.work.saveRecoveryState(state);
        continue;
      }
      for (const item of page.items) {
        signal.throwIfAborted();
        if (await this.record(item.organizationId, item.deletedAt)) recorded += 1;
      }
      if (page.nextCursor === null) {
        if (state.fullScanStartedAt === null) {
          await this.work.saveRecoveryState(state);
        } else {
          state = { ...state, lastFullScanAt: state.fullScanStartedAt, fullScanStartedAt: null };
          await this.work.completeFullScan(state);
        }
        break;
      }
      state = { ...state, cursor: page.nextCursor };
      await this.work.saveRecoveryState(state);
    }
    return { resumed, pages, recorded, ...(await this.reconcileStops(signal)) };
  }

  /** Queues a new job for each due unfinished erasure that has none alive. */
  private async resumeErasures(now: Date, signal: AbortSignal): Promise<number> {
    let resumed = 0;
    for (const organizationId of await this.work.findUnfinishedErasures(now, maxResumes)) {
      signal.throwIfAborted();
      const queued = await this.work.inTenant(organizationId, async (store) => {
        const state = await store.lock();
        if (!state.awaitsErasure()) return false;
        if (await store.erasureRunning()) {
          await store.save(state.postponeErasureCheck(now));
          return false;
        }
        const [attempt, next] = state.retryErasure(now);
        await store.enqueueErasure(attempt);
        await store.save(next);
        return true;
      });
      if (queued) resumed += 1;
    }
    return resumed;
  }

  /**
   * Works on the pending reconciliation, if any: step 1 from its stored cursor, at most
   * `maxPendingPagesPerRun` pages, then step 2 from its stored confirmation cursor, at most
   * `maxLookupsPerRun` lookups, once the walk reached the end of the export. Each page and each
   * batch commits its progress only while the stored progress is still the one this run read.
   */
  private async reconcileStops(signal: AbortSignal): Promise<Reconciliation> {
    let progress = await this.work.readReconciliation();
    let scheduled = 0;
    const released: string[] = [];
    let rescheduled = 0;
    let fenced = 0;
    const result = (reconciliation: Reconciliation['reconciliation']): Reconciliation => ({
      reconciliation,
      scheduled,
      released,
      rescheduled,
      fenced,
    });
    if (progress === null) return result('not-run');
    let pages = 0;
    while (!progress.exportComplete) {
      signal.throwIfAborted();
      if (pages === maxPendingPagesPerRun) return result('in-progress');
      const current: StopReconciliationProgress = progress;
      const page = await this.read('pending-deletions', () => this.states.page(current.cursor));
      if (page === null) return result('failed');
      pages += 1;
      let next: StopReconciliationProgress;
      if (page === 'cursor-rejected') {
        // A new walk from the first page: the marks of the abandoned one no longer count.
        next = { ...current, listing: current.listing + 1, cursor: null };
      } else {
        for (const item of page.items) {
          signal.throwIfAborted();
          if (await this.applyPendingScheduling(item, current.listing)) scheduled += 1;
        }
        next =
          page.nextCursor === null
            ? { ...current, cursor: null, exportComplete: true }
            : { ...current, cursor: page.nextCursor };
      }
      // An overlapping run moved the progress: it goes on alone.
      if (!(await this.work.saveReconciliation(current, next))) return result('in-progress');
      progress = next;
    }
    let lookups = 0;
    for (;;) {
      signal.throwIfAborted();
      const current: StopReconciliationProgress = progress;
      const stops = await this.work.findStops(current.stopCursor, lookupBatch, current.listing);
      const last = stops.at(-1);
      if (last === undefined) {
        await this.work.completeReconciliation(current);
        return result('complete');
      }
      if (lookups === maxLookupsPerRun) return result('in-progress');
      const answer = await this.read('deletion-states', () => this.states.lookup(stops));
      if (answer === null) return result('failed');
      lookups += 1;
      for (const organizationId of answer.unknown) this.reports.unknown(organizationId);
      for (const { organizationId, state } of answer.items) {
        if (!stops.includes(organizationId)) continue;
        signal.throwIfAborted();
        const outcome = await this.work.inTenant(
          organizationId,
          async (store): Promise<StopReconciliationOutcome> => {
            const [decided, next] = (await store.lock()).reconcileStop(state);
            if (decided !== 'kept') await store.save(next);
            return decided;
          },
        );
        if (outcome === 'released') {
          // Reported once committed, so a later failure of the batch does not lose it.
          this.reports.released(organizationId);
          released.push(organizationId);
        } else if (outcome === 'rescheduled') rescheduled += 1;
        else if (outcome === 'fenced') fenced += 1;
      }
      const next: StopReconciliationProgress = { ...current, stopCursor: last };
      if (stops.length < lookupBatch) {
        // The last batch: the generation completes with it.
        await this.work.completeReconciliation(current);
        return result('complete');
      }
      if (!(await this.work.saveReconciliation(current, next))) return result('in-progress');
      progress = next;
    }
  }

  /**
   * Step 1: records that the walk `listing` listed the organization and applies its scheduling
   * when its sequence is newer, as its event would, in one tenant transaction.
   */
  private applyPendingScheduling(
    item: PendingOrganizationDeletionPage['items'][number],
    listing: number,
  ): Promise<boolean> {
    return this.work.inTenant(item.organizationId, async (store) => {
      const [outcome, next] = (await store.lock()).schedule(item.deletionSequence, item.deleteAt);
      await store.markListed(listing);
      if (outcome !== 'applied') return false;
      await store.fenceReceivers(false);
      await store.save(next);
      return true;
    });
  }

  /** Runs one read of organization-service; a failure is reported and answers `null`. */
  private async read<R>(
    name: 'pending-deletions' | 'deletion-states',
    call: () => Promise<R>,
  ): Promise<R | null> {
    try {
      return await call();
    } catch {
      this.reports.unavailable(name);
      return null;
    }
  }

  /** Records one tombstone of the export like a final deletion. */
  private record(organizationId: string, deletedAt: Date): Promise<boolean> {
    return this.work.inTenant(organizationId, async (store) => {
      const [outcome, next] = (await store.lock()).delete(null, deletedAt);
      if (outcome !== 'applied') return false;
      await store.fenceReceivers(true);
      await store.save(next);
      await store.enqueueErasure();
      return true;
    });
  }
  // #endregion
}
