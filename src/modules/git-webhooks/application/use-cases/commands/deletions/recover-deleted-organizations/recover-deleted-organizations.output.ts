/**
 * Erasures resumed, pages read, tombstones newly recorded and stops released by one run of the
 * recovery.
 */
export interface RecoverDeletedOrganizationsOutput {
  // #region Properties
  /** Unfinished erasures given a new job. */
  readonly resumed: number;

  /** Pages of the export read. */
  readonly pages: number;

  /** Organizations recorded as deleted that were not yet. */
  readonly recorded: number;

  /**
   * Organizations whose webhooks are accepted again at the end of a full scan, their stop having
   * outlived its deletion (`OrganizationDeletion.releaseExpiredStop`).
   */
  readonly released: readonly string[];
  // #endregion
}
