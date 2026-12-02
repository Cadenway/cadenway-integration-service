import type { AuthoritativeDeletionState } from '../../../domain/value-objects/deletions/authoritative-deletion-state.value-object.js';

/** The answer of `getOrganizationDeletionStatesInternal` for one batch of organizations. */
export interface OrganizationDeletionStates {
  // #region Properties
  /** The current deletion state of each requested organization that exists or was deleted. */
  readonly items: readonly {
    readonly organizationId: string;
    readonly state: AuthoritativeDeletionState;
  }[];

  /** The requested ids that never named an organization. */
  readonly unknown: readonly string[];
  // #endregion
}
