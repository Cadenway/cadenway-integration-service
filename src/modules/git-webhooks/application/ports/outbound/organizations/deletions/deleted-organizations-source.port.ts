import type { DeletedOrganizationPage } from '../../../../models/deletions/deleted-organization-page.model.js';

/** The tombstone export of organization-service (`listDeletedOrganizationsInternal`). */
export interface DeletedOrganizationsSource {
  // #region Properties
  /**
   * Reads the page after the cursor, the first one for `null`; answers `cursor-rejected` when
   * organization-service refuses a cursor (`400`), and fails when unavailable.
   */
  readonly page: (cursor: string | null) => Promise<DeletedOrganizationPage | 'cursor-rejected'>;
  // #endregion
}
