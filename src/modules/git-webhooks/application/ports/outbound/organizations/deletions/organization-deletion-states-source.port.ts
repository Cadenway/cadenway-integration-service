import type { OrganizationDeletionStates } from '../../../../models/deletions/organization-deletion-states.model.js';
import type { PendingOrganizationDeletionPage } from '../../../../models/deletions/pending-organization-deletion-page.model.js';

/**
 * The reads of organization-service that reconcile the stops of the inbound webhooks
 * ("Reconciliation of the stops"): `listPendingOrganizationDeletionsInternal` and
 * `getOrganizationDeletionStatesInternal`. Both run outside any transaction and fail with a fixed
 * message on any answer but a valid `200`, a `404` or `503` included, except a stored cursor the
 * export refuses.
 */
export interface OrganizationDeletionStatesSource {
  // #region Properties
  /**
   * Reads the page of pending deletions after the cursor, the first one for `null`; answers
   * `cursor-rejected` when organization-service refuses a cursor (`400`).
   */
  readonly page: (
    cursor: string | null,
  ) => Promise<PendingOrganizationDeletionPage | 'cursor-rejected'>;

  /** Reads the current deletion state of 1 to 100 organizations. */
  readonly lookup: (organizationIds: readonly string[]) => Promise<OrganizationDeletionStates>;
  // #endregion
}
