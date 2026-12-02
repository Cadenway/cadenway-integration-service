import { OrganizationDeletion } from '../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { DeletedOrganizationsRecoveryState } from '../../../models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../models/deletions/organization-deletion-store.model.js';
import type { StopReconciliationProgress } from '../../../models/deletions/stop-reconciliation-progress.model.js';
import type { OrganizationDeletionUnitOfWork } from '../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';

/** Atelier Nord, the organization of the mockup. */
export const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';

/** In-memory deletion states, receiver fences and erasure jobs with transactional rollback. */
export class InMemoryOrganizationDeletions implements OrganizationDeletionUnitOfWork {
  // #region Properties
  /** Committed states by organization. */
  public readonly states = new Map<string, OrganizationDeletion>();

  /** Receiver fences taken, per organization, with `retire` when they were disabled. */
  public readonly fences: { readonly organizationId: string; readonly retire: boolean }[] = [];

  /** Erasure jobs queued: `erase` once per organization, then one per recovery attempt. */
  public readonly erasures: { readonly organizationId: string; readonly attempt: number | null }[] =
    [];

  /** Organizations with an erasure job waiting, retrying or running. */
  public readonly running = new Set<string>();

  /** Stored recovery state. */
  public recovery: DeletedOrganizationsRecoveryState = {
    cursor: null,
    lastFullScanAt: null,
    fullScanStartedAt: null,
  };

  /** Stored reconciliation generations and the progress of the one started. */
  public reconciliation = {
    requested: 0,
    completed: 0,
    due: false,
    listing: 0,
    cursor: null as string | null,
    exportComplete: false,
    stopCursor: null as string | null,
  };

  /** The walk of the pending export that last listed each organization. */
  public readonly listed = new Map<string, number>();
  // #endregion

  // #region Methods
  /** Runs the work, keeping its writes only when it succeeds. */
  public async inTenant<T>(
    organizationId: string,
    work: (store: OrganizationDeletionStore) => Promise<T>,
  ): Promise<T> {
    let state = this.states.get(organizationId) ?? OrganizationDeletion.initial(organizationId);
    const fences: { readonly organizationId: string; readonly retire: boolean }[] = [];
    const erasures: { readonly organizationId: string; readonly attempt: number | null }[] = [];
    let listed: number | undefined;
    const result = await work({
      find: () => Promise.resolve(state),
      lock: () => Promise.resolve(state),
      save: (next) => {
        state = next;
        return Promise.resolve();
      },
      fenceReceivers: (retire) => {
        fences.push({ organizationId, retire });
        return Promise.resolve();
      },
      enqueueErasure: (attempt) => {
        const job = { organizationId, attempt: attempt ?? null };
        const queued = !this.erasures.some(
          (existing) =>
            existing.organizationId === organizationId && existing.attempt === job.attempt,
        );
        if (queued) erasures.push(job);
        return Promise.resolve(queued);
      },
      erasureRunning: () => Promise.resolve(this.running.has(organizationId)),
      markListed: (listing) => {
        listed = listing;
        return Promise.resolve();
      },
    });
    this.states.set(organizationId, state);
    if (listed !== undefined) this.listed.set(organizationId, listed);
    this.fences.push(...fences);
    this.erasures.push(...erasures);
    return result;
  }

  /** Lists the unfinished erasures due at `now`, never checked first. */
  public findUnfinishedErasures(now: Date, limit: number): Promise<readonly string[]> {
    const due = [...this.states.values()]
      .filter(
        (state) =>
          state.awaitsErasure() &&
          (state.snapshot.nextErasureAttemptAt === null ||
            state.snapshot.nextErasureAttemptAt <= now),
      )
      .sort(
        (left, right) =>
          (left.snapshot.nextErasureAttemptAt?.getTime() ?? -1) -
          (right.snapshot.nextErasureAttemptAt?.getTime() ?? -1),
      )
      .map((state) => state.snapshot.organizationId);
    return Promise.resolve(due.slice(0, limit));
  }

  /**
   * Lists the stops without tombstone or fence by ascending organization after `after`, leaving
   * out those the walk `listing` listed.
   */
  public findStops(
    after: string | null,
    limit: number,
    listing: number,
  ): Promise<readonly string[]> {
    const stops = [...this.states.values()]
      .filter((state) => state.awaitsReconciliation())
      .map((state) => state.snapshot.organizationId)
      .filter((organizationId) => this.listed.get(organizationId) !== listing)
      .filter((organizationId) => after === null || organizationId > after)
      .sort();
    return Promise.resolve(stops.slice(0, limit));
  }

  /** Reads the stored recovery state. */
  public readRecoveryState(): Promise<DeletedOrganizationsRecoveryState> {
    return Promise.resolve(this.recovery);
  }

  /** Stores the recovery state. */
  public saveRecoveryState(state: DeletedOrganizationsRecoveryState): Promise<void> {
    this.recovery = state;
    return Promise.resolve();
  }

  /**
   * Stores the recovery state and starts the next reconciliation generation, or marks it due while
   * one is pending.
   */
  public completeFullScan(state: DeletedOrganizationsRecoveryState): Promise<void> {
    this.recovery = state;
    const current = this.reconciliation;
    this.reconciliation =
      current.requested > current.completed
        ? { ...current, due: true }
        : this.started(current.requested + 1, current.listing + 1);
    return Promise.resolve();
  }

  /** Reads the pending reconciliation. */
  public readReconciliation(): Promise<StopReconciliationProgress | null> {
    const { requested, completed, listing, cursor, exportComplete, stopCursor } =
      this.reconciliation;
    return Promise.resolve(
      requested > completed
        ? { generation: requested, listing, cursor, exportComplete, stopCursor }
        : null,
    );
  }

  /** Replaces the stored progress `previous` with `next` while it is still stored. */
  public saveReconciliation(
    previous: StopReconciliationProgress,
    next: StopReconciliationProgress,
  ): Promise<boolean> {
    if (!this.holds(previous)) return Promise.resolve(false);
    this.reconciliation = {
      ...this.reconciliation,
      listing: next.listing,
      cursor: next.cursor,
      exportComplete: next.exportComplete,
      stopCursor: next.stopCursor,
    };
    return Promise.resolve(true);
  }

  /** Completes the generation of `progress` while it is stored, starting the one due. */
  public completeReconciliation(progress: StopReconciliationProgress): Promise<boolean> {
    if (!this.holds(progress)) return Promise.resolve(false);
    const { due, listing } = this.reconciliation;
    this.reconciliation = due
      ? { ...this.started(progress.generation + 1, listing + 1), completed: progress.generation }
      : {
          ...this.started(progress.generation, listing),
          completed: progress.generation,
        };
    return Promise.resolve(true);
  }

  /** A generation started with a new walk from the first page. */
  private started(
    requested: number,
    listing: number,
  ): InMemoryOrganizationDeletions['reconciliation'] {
    return {
      requested,
      completed: this.reconciliation.completed,
      due: false,
      listing,
      cursor: null,
      exportComplete: false,
      stopCursor: null,
    };
  }

  /** Whether the stored progress is `progress`. */
  private holds(progress: StopReconciliationProgress): boolean {
    const stored = this.reconciliation;
    return (
      stored.requested === progress.generation &&
      stored.completed < progress.generation &&
      stored.listing === progress.listing &&
      stored.cursor === progress.cursor &&
      stored.exportComplete === progress.exportComplete &&
      stored.stopCursor === progress.stopCursor
    );
  }
  // #endregion
}
