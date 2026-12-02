import type { DeletedOrganizationsSource } from '../../../../ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { RecoverDeletedOrganizationsOutput } from './recover-deleted-organizations.output.js';

/** Pages one run reads at most (100 tombstones each); the next run goes on from the cursor. */
const maxPages = 20;

/**
 * Recovers the final deletions the consumer of `organization.deleted.v1` missed, from
 * `GET /internal/v1/deleted-organizations` of organization-service
 * (`listDeletedOrganizationsInternal`). Each tombstone listed is recorded as an
 * `organization.deleted.v1` without sequence, with the same receiver fence and erasure job, in the
 * tenant transaction of its organization; one already recorded changes nothing and queues its
 * unfinished erasure again.
 *
 * The cursor is stored only once every tombstone of its page is recorded, and only when the page
 * returns a next one: the next run reads the last page again, harmlessly, then the tombstones
 * added after it. The HTTP read runs outside any transaction. Two overlapping runs record the same
 * tombstones twice, which changes nothing.
 */
export class RecoverDeletedOrganizations {
  // #region Constructor
  /** Takes the unit of work of the deletion state and the tombstone export. */
  public constructor(
    private readonly work: OrganizationDeletionUnitOfWork,
    private readonly source: DeletedOrganizationsSource,
  ) {}
  // #endregion

  // #region Methods
  /** Reads the export from the stored cursor and records each tombstone. */
  public async execute(signal: AbortSignal): Promise<RecoverDeletedOrganizationsOutput> {
    let cursor = await this.work.readRecoveryCursor();
    let pages = 0;
    let recorded = 0;
    while (pages < maxPages) {
      signal.throwIfAborted();
      const page = await this.source.page(cursor);
      pages += 1;
      for (const item of page.items) {
        signal.throwIfAborted();
        const applied = await this.work.inTenant(item.organizationId, async (store) => {
          const [outcome, next] = (await store.lock()).delete(null, item.deletedAt);
          if (outcome === 'applied') {
            await store.fenceReceivers(true);
            await store.save(next);
          }
          if (next.awaitsErasure()) await store.enqueueErasure();
          return outcome === 'applied';
        });
        if (applied) recorded += 1;
      }
      if (page.nextCursor === null) break;
      await this.work.saveRecoveryCursor(page.nextCursor);
      cursor = page.nextCursor;
    }
    return { pages, recorded };
  }
  // #endregion
}
