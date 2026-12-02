/**
 * The current deletion state of an organization as organization-service answers it
 * (`getOrganizationDeletionStatesInternal`), which "Reconciliation of the stops" of
 * `asyncapi/organization-service.yaml` (`@cadenway/contracts` 0.57.0) checks a stop against:
 *
 * - `active`: no deletion is pending; `sequence` is that of the last cancellation, 0 before any
 *   deletion transition;
 * - `pending-deletion`: a scheduled deletion is neither cancelled nor finalized; `sequence` is that
 *   of its scheduling;
 * - `deleted`: the final deletion committed; `sequence` is its own, `null` when the tombstone of
 *   organization-service predates the recorded sequence.
 */
export type AuthoritativeDeletionState =
  | { readonly status: 'active'; readonly sequence: number }
  | { readonly status: 'pending-deletion'; readonly sequence: number; readonly deleteAt: Date }
  | { readonly status: 'deleted'; readonly sequence: number | null };
