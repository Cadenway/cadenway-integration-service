import type { DeletedOrganizationPage } from '../../../../models/deletions/deleted-organization-page.model.js';

/** The tombstone export of organization-service (`listDeletedOrganizationsInternal`). */
export interface DeletedOrganizationsSource {
  // #region Properties
  /** Reads the page after the cursor, the first one for `null`; fails when unavailable. */
  readonly page: (cursor: string | null) => Promise<DeletedOrganizationPage>;
  // #endregion
}
