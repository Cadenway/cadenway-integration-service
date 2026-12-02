/**
 * Tells operators that signing credentials of an erased organization's receivers are still in the
 * deployment configuration, which only they can remove.
 */
export interface RetiredReceiversReporter {
  // #region Properties
  /** Reports the configured receivers of the organization, by binding ID only, if any. */
  readonly report: (organizationId: string) => void;
  // #endregion
}
