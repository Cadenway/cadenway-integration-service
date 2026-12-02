/** One run of the erasure job of a deleted organization. */
export interface EraseOrganizationGitDataInput {
  // #region Properties
  /** The organization of the job envelope. */
  readonly organizationId: string;

  /** Stops the run between batches once the job deadline elapsed. */
  readonly signal: AbortSignal;
  // #endregion
}
