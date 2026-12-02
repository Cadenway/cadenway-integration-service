import {
  ListDeletedOrganizationsInternalResponse,
  listDeletedOrganizationsInternalQueryLimitMax,
} from '@cadenway/contracts/validators/internal/organization-service';
import { type InternalHttpClient, ProblemException } from '@cadenway/nest-common';
import { assertNoActiveTransaction } from '@cadenway/nest-common/database';

import type { DeletedOrganizationPage } from '../../../application/models/deletions/deleted-organization-page.model.js';
import type { DeletedOrganizationsSource } from '../../../application/ports/outbound/organizations/deletions/deleted-organizations-source.port.js';

/**
 * `DeletedOrganizationsSource` on `GET /internal/v1/deleted-organizations` of organization-service
 * (`listDeletedOrganizationsInternal`), signed as the issuer `integration-service` for the actor
 * `{ type: 'system', id: 'integration-service' }`, without organization or scope, as the operation
 * requires. Pages hold the maximum of 100 tombstones. The response is validated against the
 * contract. A `400` for a stored cursor answers `cursor-rejected`; any other answer fails the read
 * with a fixed message, and the job retries.
 */
export class OrganizationDeletedOrganizations implements DeletedOrganizationsSource {
  // #region Constructor
  /** Uses the Integration-signed HTTP client configured for organization-service. */
  public constructor(private readonly http: Pick<InternalHttpClient, 'fetch'>) {}
  // #endregion

  // #region Methods
  /** Reads one page of tombstones after the cursor. */
  public async page(cursor: string | null): Promise<DeletedOrganizationPage | 'cursor-rejected'> {
    assertNoActiveTransaction();
    const query = new URLSearchParams({
      limit: String(listDeletedOrganizationsInternalQueryLimitMax),
    });
    if (cursor !== null) query.set('cursor', cursor);
    try {
      const response = await this.http.fetch(
        `/internal/v1/deleted-organizations?${query.toString()}`,
        {
          method: 'GET',
          headers: { accept: 'application/json' },
          claims: {
            organizationId: null,
            actor: { type: 'system', id: 'integration-service' },
            scopes: [],
          },
        },
      );
      const mediaType = response.headers
        .get('Content-Type')
        ?.split(';', 1)[0]
        ?.trim()
        .toLowerCase();
      if (response.status === 200 && mediaType === 'application/json') {
        const page = ListDeletedOrganizationsInternalResponse.parse(await response.json());
        return {
          items: page.items.map((item) => ({
            organizationId: item.organizationId.toLowerCase(),
            deletedAt: new Date(item.deletedAt),
          })),
          nextCursor: page.nextCursor,
        };
      }
      void response.body?.cancel().catch(() => undefined);
    } catch (error) {
      // A stored cursor organization-service no longer accepts sends the recovery back to the
      // first page. Other upstream problems and validation errors can carry response data: keep
      // them out of logs.
      if (cursor !== null && error instanceof ProblemException && error.problem.status === 400) {
        return 'cursor-rejected';
      }
    }
    throw new Error('The deleted organizations export is unavailable.');
  }
  // #endregion
}
