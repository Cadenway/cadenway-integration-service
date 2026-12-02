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

  /** Reads the stored cursor of the recovery of missed deletions, null before the first page. */
  readonly readRecoveryCursor: () => Promise<string | null>;

  /** Stores the cursor of the next page of the recovery. */
  readonly saveRecoveryCursor: (cursor: string) => Promise<void>;
  // #endregion
}
