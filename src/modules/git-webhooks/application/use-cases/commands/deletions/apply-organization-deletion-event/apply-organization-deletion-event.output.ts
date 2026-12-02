import type { OrganizationDeletionOutcome } from '../../../../../domain/value-objects/deletions/organization-deletion-outcome.value-object.js';

/** What the event did to the deletion state, and whether it queued the erasure. */
export interface ApplyOrganizationDeletionEventOutput {
  // #region Properties
  /** `applied`, `stale` (older sequence) or `dropped` (after the final deletion). */
  readonly outcome: OrganizationDeletionOutcome;

  /** Whether an erasure job was queued in the transaction. */
  readonly erasureEnqueued: boolean;
  // #endregion
}
