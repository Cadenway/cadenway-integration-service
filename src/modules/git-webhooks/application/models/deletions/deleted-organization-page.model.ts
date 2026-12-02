/** One page of the tombstones of `listDeletedOrganizationsInternal`, as Integration uses them. */
export interface DeletedOrganizationPage {
  // #region Properties
  /** The organizations deleted for good, in the order of their deletion. */
  readonly items: readonly {
    readonly organizationId: string;
    readonly deletedAt: Date;
  }[];

  /** Cursor of the next page, `null` at the end of the tombstones known at the time of the read. */
  readonly nextCursor: string | null;
  // #endregion
}
