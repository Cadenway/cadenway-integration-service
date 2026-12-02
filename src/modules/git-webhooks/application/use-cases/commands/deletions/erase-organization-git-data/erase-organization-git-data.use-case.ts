import type { OrganizationDataEraser } from '../../../../ports/outbound/persistence/deletions/organization-data-eraser.port.js';
import type { RetiredReceiversReporter } from '../../../../ports/outbound/reports/deletions/retired-receivers-reporter.port.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { EraseOrganizationGitDataInput } from './erase-organization-git-data.input.js';
import type { EraseOrganizationGitDataOutput } from './erase-organization-git-data.output.js';

/**
 * Erases the Git data of an organization deleted for good (`organization.deleted.v1`, the
 * `x-consumers` entry of integration-service in `asyncapi/organization-service.yaml`): its queued
 * jobs, merge intents, dispatch claims, deliveries and their aliases, links, check observations,
 * repository mappings, purged task records and webhook receivers, batch after batch, each batch in
 * a tenant transaction of its own. It emits no event.
 *
 * It erases nothing without the tombstone. It stops only when a batch finds nothing left, never
 * on a short batch, and starts no batch once its signal aborted; a failed batch rolls back alone
 * and the retry resumes from what is left. It then records the end on the tombstone, kept for good,
 * and tells operators about the signing credentials still configured for the organization.
 */
export class EraseOrganizationGitData {
  // #region Constructor
  /** Takes the deletion state, the eraser, the operator report and the clock. */
  public constructor(
    private readonly work: OrganizationDeletionUnitOfWork,
    private readonly eraser: OrganizationDataEraser,
    private readonly reporter: RetiredReceiversReporter,
    private readonly now: () => Date,
  ) {}
  // #endregion

  // #region Methods
  /** Erases what is left of the organization. */
  public async execute(
    input: EraseOrganizationGitDataInput,
  ): Promise<EraseOrganizationGitDataOutput> {
    const { organizationId, signal } = input;
    signal.throwIfAborted();
    const state = await this.work.inTenant(organizationId, (store) => store.find());
    if (!state.isDeleted()) return { outcome: 'not-deleted' };
    let batches = 0;
    let rows = 0;
    for (;;) {
      signal.throwIfAborted();
      const batch = await this.eraser.eraseBatch(organizationId);
      if (batch.outcome === 'none-left') break;
      batches += 1;
      rows += batch.rows;
    }
    const finished = await this.work.inTenant(organizationId, async (store) => {
      const locked = await store.lock();
      const erased = locked.finishErasure(this.now());
      if (erased === locked) return false;
      await store.save(erased);
      return true;
    });
    if (finished) this.reporter.report(organizationId);
    return { outcome: 'erased', batches, rows };
  }
  // #endregion
}
