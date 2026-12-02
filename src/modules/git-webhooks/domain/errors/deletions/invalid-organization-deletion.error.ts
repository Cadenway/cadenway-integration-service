import { DomainError } from '../links/domain.error.js';

/** Refuses a deletion state or transition that breaks the ordering of the deletion events. */
export class InvalidOrganizationDeletionError extends DomainError {
  // #region Constructor
  /** Names the broken rule with a fixed reason, without organization data. */
  public constructor(reason: 'invalid-sequence' | 'invalid-state' | 'not-deleted') {
    super(`The organization deletion state is invalid: ${reason}.`);
    this.name = 'InvalidOrganizationDeletionError';
  }
  // #endregion
}
