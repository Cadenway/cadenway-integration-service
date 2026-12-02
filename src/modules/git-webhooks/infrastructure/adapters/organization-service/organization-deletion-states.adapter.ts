import {
  GetOrganizationDeletionStatesInternalBody,
  GetOrganizationDeletionStatesInternalResponse,
  ListPendingOrganizationDeletionsInternalResponse,
  listPendingOrganizationDeletionsInternalQueryLimitMax,
} from '@cadenway/contracts/validators/internal/organization-service';
import { type InternalHttpClient, ProblemException } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { OrganizationDeletionStates } from '../../../application/models/deletions/organization-deletion-states.model.js';
import type { PendingOrganizationDeletionPage } from '../../../application/models/deletions/pending-organization-deletion-page.model.js';
import type { OrganizationDeletionStatesSource } from '../../../application/ports/outbound/organizations/deletions/organization-deletion-states-source.port.js';
import type { AuthoritativeDeletionState } from '../../../domain/value-objects/deletions/authoritative-deletion-state.value-object.js';

/** One validated entry of the state lookup. */
type StateEntry = ReturnType<
  typeof GetOrganizationDeletionStatesInternalResponse.parse
>['items'][number];

/** The claims of both reads: the system actor `integration-service`, without organization. */
const systemClaims = {
  organizationId: null,
  actor: { type: 'system' as const, id: 'integration-service' },
  scopes: [],
};

/**
 * `OrganizationDeletionStatesSource` on `GET /internal/v1/pending-organization-deletions`
 * (`listPendingOrganizationDeletionsInternal`) and `POST /internal/v1/organization-deletion-states/lookup`
 * (`getOrganizationDeletionStatesInternal`) of organization-service, signed as the issuer
 * `integration-service` for the system actor without organization or scope, as both operations
 * require. Pending pages hold the maximum of 100 items. Requests and responses are validated
 * against the contract and organization ids are lowercased. A `400` for a stored cursor of the export
 * answers `cursor-rejected`; any other answer but a valid `200` fails the read with a fixed message,
 * so no upstream or validation detail reaches the logs.
 */
export class OrganizationDeletionStatesAdapter implements OrganizationDeletionStatesSource {
  // #region Constructor
  /** Uses the Integration-signed HTTP client configured for organization-service. */
  public constructor(private readonly http: Pick<InternalHttpClient, 'fetch'>) {}
  // #endregion

  // #region Methods
  /** Reads one page of pending deletions after the cursor, outside a transaction. */
  public async page(
    cursor: string | null,
  ): Promise<PendingOrganizationDeletionPage | 'cursor-rejected'> {
    assertNoActiveTransaction();
    const query = new URLSearchParams({
      limit: String(listPendingOrganizationDeletionsInternalQueryLimitMax),
    });
    if (cursor !== null) query.set('cursor', cursor);
    try {
      const response = await this.http.fetch(
        `/internal/v1/pending-organization-deletions?${query.toString()}`,
        { method: 'GET', headers: { accept: 'application/json' }, claims: systemClaims },
      );
      if (isJson(response)) {
        const page = ListPendingOrganizationDeletionsInternalResponse.parse(await response.json());
        return {
          items: page.items.map((item) => ({
            organizationId: item.organizationId.toLowerCase(),
            deletionSequence: item.deletionSequence,
            deleteAt: new Date(item.deleteAt),
          })),
          nextCursor: page.nextCursor,
        };
      }
      void response.body?.cancel().catch(() => undefined);
    } catch (error) {
      // A stored cursor the export no longer accepts restarts it. Other upstream problems and
      // validation errors can carry response data: keep them out of logs.
      if (cursor !== null && error instanceof ProblemException && error.problem.status === 400) {
        return 'cursor-rejected';
      }
    }
    throw new Error('The pending organization deletions export is unavailable.');
  }

  /** Reads the current deletion state of 1 to 100 organizations, outside a transaction. */
  public async lookup(organizationIds: readonly string[]): Promise<OrganizationDeletionStates> {
    assertNoActiveTransaction();
    try {
      const body = GetOrganizationDeletionStatesInternalBody.parse({
        organizationIds: [...organizationIds],
      });
      const response = await this.http.fetch('/internal/v1/organization-deletion-states/lookup', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        claims: systemClaims,
      });
      if (isJson(response)) {
        const answer = GetOrganizationDeletionStatesInternalResponse.parse(await response.json());
        return {
          items: answer.items.map((item) => ({
            organizationId: item.organizationId.toLowerCase(),
            state: toState(item),
          })),
          unknown: answer.unknown.map((organizationId) => organizationId.toLowerCase()),
        };
      }
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Upstream problems and validation errors can carry response data: keep them out of logs.
    }
    throw new Error('The organization deletion states lookup is unavailable.');
  }
  // #endregion
}

/** Maps one validated entry of the lookup to the state the domain reconciles a stop against. */
function toState(entry: StateEntry): AuthoritativeDeletionState {
  switch (entry.status) {
    case 'active':
      return { status: 'active', sequence: entry.deletionSequence };
    case 'pending-deletion':
      return {
        status: 'pending-deletion',
        sequence: entry.deletionSequence,
        deleteAt: new Date(entry.pendingDeletion.deleteAt),
      };
    case 'deleted':
      return { status: 'deleted', sequence: entry.deletionSequence };
  }
}

/** Whether the answer is a `200` with a JSON body. */
function isJson(response: Response): boolean {
  return (
    response.status === 200 &&
    response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase() ===
      'application/json'
  );
}
