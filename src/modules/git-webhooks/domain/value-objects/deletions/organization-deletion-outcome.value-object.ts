/**
 * What a deletion event did to the state: `applied` changed it, `stale` was older than the
 * applied sequence and `dropped` arrived after the final deletion.
 */
export type OrganizationDeletionOutcome = 'applied' | 'stale' | 'dropped';
