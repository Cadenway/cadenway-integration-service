/**
 * Tells operators that the recovery accepted again the inbound webhooks of an organization whose
 * deletion stop outlived its deletion: its cancellation event was missed.
 */
export interface ReleasedStopsReporter {
  // #region Properties
  /** Reports one committed release, by organization ID only, as soon as it committed. */
  readonly report: (organizationId: string) => void;
  // #endregion
}
