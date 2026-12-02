import type { OrganizationErasureBatch } from '../../../../models/deletions/organization-erasure-batch.model.js';

/** Erases the Git data of a deleted organization one bounded batch at a time. */
export interface OrganizationDataEraser {
  // #region Properties
  /** Removes one batch in its own tenant transaction, or reports that nothing is left. */
  readonly eraseBatch: (organizationId: string) => Promise<OrganizationErasureBatch>;

  /**
   * Whether a job of the organization is still waiting, retrying or running in a Git queue: such
   * a job may still write rows the erasure must remove.
   */
  readonly hasLiveJobs: (organizationId: string) => Promise<boolean>;
  // #endregion
}
