/** The deletion state Integration keeps for one organization, as stored. */
export interface OrganizationDeletionSnapshot {
  // #region Properties
  /** The organization the state belongs to. */
  readonly organizationId: string;

  /** Highest `deletionSequence` applied to the state, 0 before any deletion event. */
  readonly appliedSequence: number;

  /** Whether the inbound webhook deliveries of the organization are ignored. */
  readonly webhooksStopped: boolean;

  /**
   * The `deleteAt` of the scheduling that stopped the webhooks, while they are stopped and no
   * tombstone is recorded; null otherwise, and for a stop recorded before it was kept.
   */
  readonly stopDeleteAt: Date | null;

  /**
   * The durable final-deletion fence: whether a `deleted` answer of the state lookup reported the
   * final deletion before its tombstone was recorded here. It drops every later scheduling or
   * cancellation, never `organization.deleted.v1` nor a tombstone of the export.
   */
  readonly finalDeletionObserved: boolean;

  /** The `deletionSequence` of that final deletion, null when the answer carried none. */
  readonly finalDeletionSequence: number | null;

  /** When the organization was deleted for good: its tombstone, kept for good. */
  readonly deletedAt: Date | null;

  /** When the erasure of its Git data completed. */
  readonly erasedAt: Date | null;

  /** Erasure jobs queued again by the recovery after the first one stopped short. */
  readonly erasureAttempts: number;

  /** Earliest time the recovery checks an unfinished erasure again, null to check at once. */
  readonly nextErasureAttemptAt: Date | null;
  // #endregion
}
