/** Erasures resumed, pages read and tombstones newly recorded by one run of the recovery. */
export interface RecoverDeletedOrganizationsOutput {
  // #region Properties
  /** Unfinished erasures given a new job. */
  readonly resumed: number;

  /** Pages of the export read. */
  readonly pages: number;

  /** Organizations recorded as deleted that were not yet. */
  readonly recorded: number;
  // #endregion
}
