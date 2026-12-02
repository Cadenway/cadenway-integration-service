import type { DeletedOrganizationsRecoveryState } from '../../../../models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../../models/deletions/organization-deletion-store.model.js';

/** Transactions of the organization deletion state and of the recovery cursor. */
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
   * Lists, across organizations, up to `limit` organizations whose webhooks a scheduling stops,
   * without tombstone, whose `deleteAt` is at or before `before`, the oldest first.
   */
  readonly findReleasableStops: (before: Date, limit: number) => Promise<readonly string[]>;

  /** Reads where the recovery of missed deletions stands, all null before its first run. */
  readonly readRecoveryState: () => Promise<DeletedOrganizationsRecoveryState>;

  /** Stores where the recovery of missed deletions stands. */
  readonly saveRecoveryState: (state: DeletedOrganizationsRecoveryState) => Promise<void>;
  // #endregion
}
