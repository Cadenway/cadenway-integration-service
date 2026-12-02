/**
 * Tells operators what the reconciliation of the webhook stops found, by organization ID only:
 * each stop it released (its cancellation event was missed), each organization organization-service
 * does not know, and a read of organization-service that failed, which keeps the stops.
 */
export interface StopReconciliationReporter {
  // #region Properties
  /** Reports one committed release, as soon as it committed. */
  readonly released: (organizationId: string) => void;

  /** Reports a stop whose organization the state lookup lists as `unknown`: an anomaly. */
  readonly unknown: (organizationId: string) => void;

  /** Reports that a read failed, so the stops are kept until the next full scan. */
  readonly unavailable: (read: 'pending-deletions' | 'deletion-states') => void;
  // #endregion
}
