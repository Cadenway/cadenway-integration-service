/**
 * What one run of the erasure did: nothing without a tombstone, `waiting` when a live Git job of
 * the organization kept it from recording the end, or `erased` once the end is recorded.
 */
export type EraseOrganizationGitDataOutput =
  | { readonly outcome: 'not-deleted' }
  | {
      readonly outcome: 'waiting' | 'erased';
      readonly batches: number;
      readonly rows: number;
    };
