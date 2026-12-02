import type { StopReconciliationOutcome } from '../../../../../domain/value-objects/deletions/stop-reconciliation-outcome.value-object.js';
import type { OrganizationDeletionStates } from '../../../../models/deletions/organization-deletion-states.model.js';
import type { PendingOrganizationDeletionPage } from '../../../../models/deletions/pending-organization-deletion-page.model.js';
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
 * Pages of the pending deletions export one reconciliation reads at most (100 each); a longer
 * export leaves the reconciliation incomplete, so no stop is released from a partial list.
 */
const maxPendingPages = 100;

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
 * When a full scan reaches the end of the export, the stops are reconciled ("Reconciliation of
 * the stops" of `asyncapi/organization-service.yaml`, `@cadenway/contracts` 0.57.0) before the end
 * of the scan is stored, so a run that fails in between reconciles them at its next end. The
 * consumers of the three events are subscribed before, as the durables exist whenever the recovery
 * is scheduled.
 *
 * 1. The pending deletions export is paged to its end; each listed scheduling is applied as a
 *    missed `organization.deletion-scheduled.v1`, in its own tenant transaction.
 * 2. Only once that export is complete, every stop it did not list, without tombstone or fence,
 *    is confirmed with the state lookup, 100 organizations a call; each answer is applied in the
 *    tenant transaction of its organization, under the deletion lock, against the state held then
 *    (`OrganizationDeletion.reconcileStop`), so an event applied meanwhile wins.
 *
 * A read that fails, a `404` or `503` included, keeps the stops left and records nothing more; it
 * is reported, and the next full scan tries again. An `unknown` organization keeps its stop and is
 * reported as an anomaly. Each release is reported as soon as it commits.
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
  /** Resumes unfinished erasures, reads the export, and reconciles the stops after a full scan. */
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
    let reconciliation: Reconciliation = {
      reconciliation: 'not-run',
      scheduled: 0,
      released: [],
      rescheduled: 0,
      fenced: 0,
    };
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
        if (state.fullScanStartedAt !== null) {
          reconciliation = await this.reconcileStops(signal);
          state = { ...state, lastFullScanAt: state.fullScanStartedAt, fullScanStartedAt: null };
        }
        await this.work.saveRecoveryState(state);
        break;
      }
      state = { ...state, cursor: page.nextCursor };
      await this.work.saveRecoveryState(state);
    }
    return { resumed, pages, recorded, ...reconciliation };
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

  /** Runs both steps of the reconciliation; step 2 only after a complete pending export. */
  private async reconcileStops(signal: AbortSignal): Promise<Reconciliation> {
    const listed = new Set<string>();
    let scheduled = 0;
    let cursor: string | null = null;
    let pages = 0;
    do {
      signal.throwIfAborted();
      const incomplete: Reconciliation = {
        reconciliation: 'incomplete',
        scheduled,
        released: [],
        rescheduled: 0,
        fenced: 0,
      };
      if (pages === maxPendingPages) {
        this.reports.unavailable('pending-deletions');
        return incomplete;
      }
      const from: string | null = cursor;
      const page: PendingOrganizationDeletionPage | null = await this.read(
        'pending-deletions',
        (): Promise<PendingOrganizationDeletionPage> => this.states.page(from),
      );
      if (page === null) return incomplete;
      pages += 1;
      for (const item of page.items) {
        signal.throwIfAborted();
        listed.add(item.organizationId);
        if (await this.applyPendingScheduling(item)) scheduled += 1;
      }
      cursor = page.nextCursor;
    } while (cursor !== null);
    return { scheduled, ...(await this.confirmUnlistedStops(listed, signal)) };
  }

  /** Step 1: applies a listed scheduling whose sequence is newer, as its event would. */
  private applyPendingScheduling(
    item: PendingOrganizationDeletionPage['items'][number],
  ): Promise<boolean> {
    return this.work.inTenant(item.organizationId, async (store) => {
      const [outcome, next] = (await store.lock()).schedule(item.deletionSequence, item.deleteAt);
      if (outcome !== 'applied') return false;
      await store.fenceReceivers(false);
      await store.save(next);
      return true;
    });
  }

  /** Step 2: confirms, 100 at a time, every stop the pending export did not list. */
  private async confirmUnlistedStops(
    listed: ReadonlySet<string>,
    signal: AbortSignal,
  ): Promise<Omit<Reconciliation, 'scheduled'>> {
    const released: string[] = [];
    let rescheduled = 0;
    let fenced = 0;
    let after: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const stops = await this.work.findStops(after, lookupBatch);
      const unlisted = stops.filter((organizationId) => !listed.has(organizationId));
      if (unlisted.length > 0) {
        const answer: OrganizationDeletionStates | null = await this.read('deletion-states', () =>
          this.states.lookup(unlisted),
        );
        if (answer === null) return { reconciliation: 'incomplete', released, rescheduled, fenced };
        for (const organizationId of answer.unknown) this.reports.unknown(organizationId);
        for (const { organizationId, state } of answer.items) {
          if (!unlisted.includes(organizationId)) continue;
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
      }
      const last = stops.at(-1);
      if (stops.length < lookupBatch || last === undefined) break;
      after = last;
    }
    return { reconciliation: 'complete', released, rescheduled, fenced };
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
