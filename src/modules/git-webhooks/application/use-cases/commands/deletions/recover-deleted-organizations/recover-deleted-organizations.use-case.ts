import { OrganizationDeletion } from '../../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import type { ReleasedStopsReporter } from '../../../../ports/outbound/reports/deletions/released-stops-reporter.port.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { RecoverDeletedOrganizationsOutput } from './recover-deleted-organizations.output.js';

/** Pages one run reads at most (100 tombstones each); the next run goes on from the cursor. */
const maxPages = 20;

/** Unfinished erasures one run checks at most. */
const maxResumes = 50;

/** Interval between two full scans of the export from its first page: one day. */
const fullScanIntervalMs = 24 * 60 * 60 * 1000;

/** Stops one finished full scan releases at most; the next full scan releases the others. */
const maxReleased = 100;

/**
 * Recovers what the consumer of `organization.deleted.v1` and the erasure jobs left undone.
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
 * attempts and their backoff included. Once a day
 * a full scan reads the export again from its first page, since a tombstone can sort behind the
 * stored cursor, and a cursor organization-service rejects starts one at once. When a full scan
 * reaches the end of the export, the webhooks of the organizations whose stop outlived its deletion
 * are accepted again (`releaseExpiredStops`), before the end of the scan is stored, so a run that
 * fails in between releases them at its next end. The state is stored
 * after every page; the last page is read again on the next run, harmlessly. The HTTP read runs
 * outside any transaction, and two overlapping runs record the same tombstones twice, which
 * changes nothing (review of Cadenway/cadenway-integration-service#37).
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /**
   * Takes the unit of work of the deletion state, the tombstone export, the clock and the reporter
   * of each committed release.
   */
  public constructor(
    private readonly work: OrganizationDeletionUnitOfWork,
    private readonly source: DeletedOrganizationsSource,
    private readonly now: () => Date,
    private readonly releases: ReleasedStopsReporter,
  ) {}
  // #endregion

  // #region Methods
  /** Resumes unfinished erasures, then reads the export and records each tombstone. */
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
    let released: readonly string[] = [];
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
          released = await this.releaseExpiredStops(state.fullScanStartedAt, signal);
          state = { ...state, lastFullScanAt: state.fullScanStartedAt, fullScanStartedAt: null };
        }
        await this.work.saveRecoveryState(state);
        break;
      }
      state = { ...state, cursor: page.nextCursor };
      await this.work.saveRecoveryState(state);
    }
    return { resumed, pages, recorded, released };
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
   * Accepts again the webhooks a scheduling stopped when the full scan that started at `scanStart`
   * and just reached the end of the export, a day or more after its `deleteAt`, listed no tombstone
   * of the organization: the cancellation was missed, or the deletion is no longer pending. Each
   * candidate is locked in its tenant transaction and checked again, so a deletion event committed
   * meanwhile wins.
   */
  private async releaseExpiredStops(scanStart: Date, signal: AbortSignal): Promise<string[]> {
    const released: string[] = [];
    const candidates = await this.work.findReleasableStops(
      OrganizationDeletion.releasableBefore(scanStart),
      maxReleased,
    );
    for (const organizationId of candidates) {
      signal.throwIfAborted();
      const freed = await this.work.inTenant(organizationId, async (store) => {
        const current = await store.lock();
        const next = current.releaseExpiredStop(scanStart);
        if (next === current) return false;
        await store.save(next);
        return true;
      });
      if (freed) {
        // Reported once committed, so a later failure of the batch does not lose it.
        this.releases.report(organizationId);
        released.push(organizationId);
      }
    }
    return released;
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
