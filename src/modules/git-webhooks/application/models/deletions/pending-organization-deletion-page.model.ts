/** One page of `listPendingOrganizationDeletionsInternal`, as Integration uses it. */
export interface PendingOrganizationDeletionPage {
  // #region Properties
  /** The organizations whose deletion was pending when the page was read, by ascending id. */
  readonly items: readonly {
    readonly organizationId: string;
    readonly deletionSequence: number;
    readonly deleteAt: Date;
  }[];

  /** Cursor of the next page, `null` only at the end of the export. */
  readonly nextCursor: string | null;
  // #endregion
}
