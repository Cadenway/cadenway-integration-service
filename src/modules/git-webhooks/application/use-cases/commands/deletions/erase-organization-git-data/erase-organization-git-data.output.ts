/** What one run of the erasure did. */
export type EraseOrganizationGitDataOutput =
  | { readonly outcome: 'not-deleted' }
  | { readonly outcome: 'erased'; readonly batches: number; readonly rows: number };
