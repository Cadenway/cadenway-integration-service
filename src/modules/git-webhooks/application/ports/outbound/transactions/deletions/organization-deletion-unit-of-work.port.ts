import type { DeletedOrganizationsRecoveryState } from '../../../../models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../../models/deletions/organization-deletion-store.model.js';
import type { StopReconciliationProgress } from '../../../../models/deletions/stop-reconciliation-progress.model.js';

/** Transactions of the organization deletion state, of the recovery cursor and of the reconciliation. */
export interface OrganizationDeletionUnitOfWork {
  // #region Properties
  /**
   * Runs the work in the tenant transaction of the organization; joins the broker receipt
   * transaction of the deduplicator when one is active for the same organization.
   */
  readonly inTenant: <T>(
    organizationId: string,
    work: (store: OrganizationDeletionStore) => Promise<T>,
  ) => Promise<T>;

  /**
   * Lists, across organizations, the tombstones whose erasure is unfinished and due for a check
   * at `now`, those never checked first, then by their next check.
   */
  readonly findUnfinishedErasures: (now: Date, limit: number) => Promise<readonly string[]>;

  /**
   * Lists, across organizations and by ascending id after `after` (from the first for `null`), up to
   * `limit` organizations whose webhooks a scheduling stops, with neither tombstone nor fence,
   * whether or not the `deleteAt` of their stop was recorded, leaving out those the walk `listing`
   * of the pending deletions export listed.
   */
  readonly findStops: (
    after: string | null,
    limit: number,
    listing: number,
  ) => Promise<readonly string[]>;

  /** Reads where the recovery of missed deletions stands, all null before its first run. */
  readonly readRecoveryState: () => Promise<DeletedOrganizationsRecoveryState>;

  /** Stores where the recovery of missed deletions stands, leaving the reconciliation as it is. */
  readonly saveRecoveryState: (state: DeletedOrganizationsRecoveryState) => Promise<void>;

  /**
   * Stores the state of a full scan that reached the end of the export and, in the same statement,
   * starts a new reconciliation generation with a new walk when none is pending, or marks one due,
   * which starts when the pending one completes, without touching its progress.
   */
  readonly completeFullScan: (state: DeletedOrganizationsRecoveryState) => Promise<void>;

  /** Reads the pending reconciliation, or null when the last one requested completed. */
  readonly readReconciliation: () => Promise<StopReconciliationProgress | null>;

  /**
   * Replaces the stored progress `previous` with `next` only while the stored progress is still
   * `previous`; returns false when an overlapping run moved it, which then goes on alone.
   */
  readonly saveReconciliation: (
    previous: StopReconciliationProgress,
    next: StopReconciliationProgress,
  ) => Promise<boolean>;

  /**
   * Records the generation of `progress` completed only while the stored progress is still
   * `progress`, and starts the generation marked due, if any, with a new walk; returns false when an
   * overlapping run moved it.
   */
  readonly completeReconciliation: (progress: StopReconciliationProgress) => Promise<boolean>;
  // #endregion
}
