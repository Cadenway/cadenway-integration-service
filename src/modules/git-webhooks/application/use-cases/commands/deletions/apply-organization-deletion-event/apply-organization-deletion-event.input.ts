/** One deletion event of organization-service, validated at the broker boundary. */
export interface ApplyOrganizationDeletionEventInput {
  // #region Properties
  /** Which of the three events: scheduling, cancellation or final deletion. */
  readonly kind: 'scheduled' | 'cancelled' | 'deleted';

  /** The organization of the event, equal to the verified broker context. */
  readonly organizationId: string;

  /** Its `deletionSequence`, the order of the deletion state. */
  readonly deletionSequence: number;

  /** When the transition was committed by organization-service. */
  readonly occurredAt: Date;

  /** The `deleteAt` of a scheduling, null for the other two events. */
  readonly deleteAt: Date | null;
  // #endregion
}
