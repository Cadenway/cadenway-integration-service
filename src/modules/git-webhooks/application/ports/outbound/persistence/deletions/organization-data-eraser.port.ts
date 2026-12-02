import type { OrganizationErasureBatch } from '../../../../models/deletions/organization-erasure-batch.model.js';

/** Erases the Git data of a deleted organization one bounded batch at a time. */
export interface OrganizationDataEraser {
  // #region Properties
  /** Removes one batch in its own tenant transaction, or reports that nothing is left. */
  readonly eraseBatch: (organizationId: string) => Promise<OrganizationErasureBatch>;
  // #endregion
}
