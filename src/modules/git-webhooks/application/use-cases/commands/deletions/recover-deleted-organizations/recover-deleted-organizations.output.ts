/**
 * Erasures resumed, pages read and tombstones newly recorded by one run of the recovery, with what
 * the reconciliation of the stops did when the run finished a full scan.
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
   * Whether the reconciliation of the stops ran: `not-run` outside the end of a full scan,
   * `incomplete` when a read of organization-service failed and the stops left were kept.
   */
  readonly reconciliation: 'not-run' | 'complete' | 'incomplete';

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
