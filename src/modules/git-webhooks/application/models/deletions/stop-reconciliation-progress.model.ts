/**
 * Where the pending reconciliation of the stops stands. Each finished full scan of the tombstone
 * export requests a new generation, which replaces one still pending; the recovery works on it at
 * every run until it completes.
 */
export interface StopReconciliationProgress {
  // #region Properties
  /** The generation requested, greater than the last one completed. */
  readonly generation: number;

  /** Cursor of the next page of the pending deletions export, null to read its first page. */
  readonly cursor: string | null;

  /** Whether that export reached `nextCursor: null` in this generation (step 1 done). */
  readonly exportComplete: boolean;
  // #endregion
}
