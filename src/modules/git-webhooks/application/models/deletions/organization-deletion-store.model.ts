import type { OrganizationDeletion } from '../../../domain/aggregates/deletions/organization-deletion.aggregate.js';

/**
 * The deletion state of one organization inside its tenant transaction, with the fences and the
 * erasure job that commit with it.
 */
export interface OrganizationDeletionStore {
  // #region Properties
  /** Reads the state without locking it, or the initial state when none is stored. */
  readonly find: () => Promise<OrganizationDeletion>;

  /**
   * Takes the organization deletion lock, which every task purge holds shared, and locks the state
   * row, created at the initial state when missing, so the events of one organization serialize.
   */
  readonly lock: () => Promise<OrganizationDeletion>;

  /** Stores the state returned by a transition. */
  readonly save: (deletion: OrganizationDeletion) => Promise<void>;

  /**
   * Locks every webhook receiver of the organization, so admissions, dispatches, check refreshes
   * and merge intent attempts already holding one commit first and later ones read the new state.
   * With `retire`, also disables them for good, which the same transactions already refuse.
   */
  readonly fenceReceivers: (retire: boolean) => Promise<void>;

  /**
   * Records the erasure job of the organization; returns whether a job was queued. Without
   * `attempt`, the first job, queued once; with it, the job of that attempt of the recovery.
   */
  readonly enqueueErasure: (attempt?: number) => Promise<boolean>;

  /** Whether an erasure job of the organization is waiting, retrying or running. */
  readonly erasureRunning: () => Promise<boolean>;

  /**
   * Records that the pending deletions export listed the organization in the reconciliation
   * `generation`, on its state row, which `lock` created; its step 2 then leaves it out.
   */
  readonly markListed: (generation: number) => Promise<void>;
  // #endregion
}
