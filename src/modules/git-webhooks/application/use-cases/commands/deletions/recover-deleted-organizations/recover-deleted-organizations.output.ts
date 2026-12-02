/**
 * Erasures resumed, pages read and tombstones newly recorded by one run of the recovery, with what
 * the run did to the pending reconciliation of the stops.
 */
export interface RecoverDeletedOrganizationsOutput {
  // #region Properties
  /** Unfinished erasures given a new job. */
  readonly resumed: number;

  /** Pages of the tombstone export read. */
  readonly pages: number;

  /** Organizations recorded as deleted that were not yet. */
  readonly recorded: number;

  /**
   * Where the reconciliation of the stops stands after the run: `not-run` when none is pending,
   * `in-progress` when the run read its page budget of the pending export or a newer generation
   * replaced it, `failed` when a read of organization-service failed (the stops left are kept and
   * the next run tries again), `complete` once its generation completed.
   */
  readonly reconciliation: 'not-run' | 'in-progress' | 'failed' | 'complete';

  /** Schedulings of the pending deletions export applied as missed schedulings (step 1). */
  readonly scheduled: number;

  /** Organizations whose webhooks the state lookup accepted again (step 2). */
  readonly released: readonly string[];

  /** Newer schedulings the state lookup reported, applied to a stop (step 2). */
  readonly rescheduled: number;

  /** Final deletions the state lookup reported, recorded as a fence (step 2). */
  readonly fenced: number;
  // #endregion
}
