/** Where the recovery of missed deletions stands in the tombstone export. */
export interface DeletedOrganizationsRecoveryState {
  // #region Properties
  /** Cursor of the next page to read, null to read from the first page. */
  readonly cursor: string | null;

  /** Start of the last full scan of the export that reached its end. */
  readonly lastFullScanAt: Date | null;

  /** Start of the full scan in progress, which reads the export again from its first page. */
  readonly fullScanStartedAt: Date | null;
  // #endregion
}
