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

  /** Stored reconciliation generations and the progress of the one requested. */
  public reconciliation = {
    requested: 0,
    completed: 0,
    cursor: null as string | null,
    exportComplete: false,
  };

  /** The reconciliation generation whose pending export listed each organization. */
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
      markListed: (generation) => {
        listed = generation;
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
   * out those listed in `generation`.
   */
  public findStops(
    after: string | null,
    limit: number,
    generation: number,
  ): Promise<readonly string[]> {
    const stops = [...this.states.values()]
      .filter((state) => state.awaitsReconciliation())
      .map((state) => state.snapshot.organizationId)
      .filter((organizationId) => this.listed.get(organizationId) !== generation)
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

  /** Stores the recovery state and requests the next reconciliation generation. */
  public completeFullScan(state: DeletedOrganizationsRecoveryState): Promise<void> {
    this.recovery = state;
    this.reconciliation = {
      ...this.reconciliation,
      requested: this.reconciliation.requested + 1,
      cursor: null,
      exportComplete: false,
    };
    return Promise.resolve();
  }

  /** Reads the pending reconciliation. */
  public readReconciliation(): Promise<StopReconciliationProgress | null> {
    const { requested, completed, cursor, exportComplete } = this.reconciliation;
    return Promise.resolve(
      requested > completed ? { generation: requested, cursor, exportComplete } : null,
    );
  }

  /** Stores the progress while its generation is the one requested. */
  public saveReconciliation(progress: StopReconciliationProgress): Promise<boolean> {
    const { requested, completed } = this.reconciliation;
    if (requested !== progress.generation || completed >= progress.generation) {
      return Promise.resolve(false);
    }
    this.reconciliation = {
      ...this.reconciliation,
      cursor: progress.cursor,
      exportComplete: progress.exportComplete,
    };
    return Promise.resolve(true);
  }

  /** Records the generation completed while it is the one requested. */
  public completeReconciliation(generation: number): Promise<boolean> {
    const { requested, completed } = this.reconciliation;
    if (requested !== generation || completed >= generation) return Promise.resolve(false);
    this.reconciliation = { ...this.reconciliation, completed: generation, cursor: null };
    return Promise.resolve(true);
  }
  // #endregion
}
