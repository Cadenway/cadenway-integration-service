/**
 * Where the pending reconciliation of the stops stands. A finished full scan of the tombstone
 * export starts a new generation when none is pending, or marks one due, which starts once the
 * pending one completes; the recovery works on the pending generation at every run until it
 * completes.
 */
export interface StopReconciliationProgress {
  // #region Properties
  /** The generation requested, greater than the last one completed. */
  readonly generation: number;

  /**
   * The current walk of the pending deletions export, unique across generations: each walk from
   * the first page takes a new one, and the organizations it lists are marked with it.
   */
  readonly listing: number;

  /** Cursor of the next page of the pending deletions export, null to read its first page. */
  readonly cursor: string | null;

  /** Whether the walk `listing` reached `nextCursor: null` (step 1 done). */
  readonly exportComplete: boolean;

  /** The last organization step 2 confirmed, null before its first batch. */
  readonly stopCursor: string | null;
  // #endregion
}
