/** What one erasure batch removed: rows of one table, or nothing left anywhere. */
export type OrganizationErasureBatch =
  | { readonly outcome: 'erased'; readonly table: string; readonly rows: number }
  | { readonly outcome: 'none-left' };
