import { OrganizationDeletion } from '../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { DeletedOrganizationsRecoveryState } from '../../../models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../models/deletions/organization-deletion-store.model.js';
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
    });
    this.states.set(organizationId, state);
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

  /** Lists the stops of a scheduling whose `deleteAt` is at or before `before`, the oldest first. */
  public findReleasableStops(before: Date, limit: number): Promise<readonly string[]> {
    const releasable = [...this.states.values()]
      .filter(
        (state) => state.snapshot.stopDeleteAt !== null && state.snapshot.stopDeleteAt <= before,
      )
      .sort(
        (left, right) =>
          (left.snapshot.stopDeleteAt?.getTime() ?? 0) -
          (right.snapshot.stopDeleteAt?.getTime() ?? 0),
      )
      .map((state) => state.snapshot.organizationId);
    return Promise.resolve(releasable.slice(0, limit));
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
  // #endregion
}
