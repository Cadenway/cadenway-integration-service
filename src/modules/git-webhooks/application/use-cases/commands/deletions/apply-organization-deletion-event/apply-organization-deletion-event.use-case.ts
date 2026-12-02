import type { OrganizationDeletion } from '../../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import type { OrganizationDeletionOutcome } from '../../../../../domain/value-objects/deletions/organization-deletion-outcome.value-object.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { ApplyOrganizationDeletionEventInput } from './apply-organization-deletion-event.input.js';
import type { ApplyOrganizationDeletionEventOutput } from './apply-organization-deletion-event.output.js';

/**
 * Applies a deletion event of organization-service to the deletion state of its organization, in
 * the tenant transaction the deduplicator opened for the event, so the state, the receiver fence,
 * the erasure job and the processed event id commit together or not at all.
 *
 * An applied scheduling locks the receivers of the organization, so a delivery already admitted
 * under one commits first and every later one reads the stop. An applied final deletion retires
 * them for good, which also refuses the dispatch, check refresh and merge intent work still queued,
 * records the tombstone and queues the erasure. A redelivery changes nothing and queues nothing:
 * the recovery of missed deletions resumes an erasure whose job stopped, with its own backoff.
 * Idempotent: a redelivered event finds its sequence applied.
 */
export class ApplyOrganizationDeletionEvent {
  // #region Constructor
  /** Takes the unit of work of the deletion state. */
  public constructor(private readonly work: OrganizationDeletionUnitOfWork) {}
  // #endregion

  // #region Methods
  /** Applies the event. */
  public execute(
    input: ApplyOrganizationDeletionEventInput,
  ): Promise<ApplyOrganizationDeletionEventOutput> {
    return this.work.inTenant(input.organizationId, async (store) => {
      const current: OrganizationDeletion = await store.lock();
      let outcome: OrganizationDeletionOutcome;
      let next: OrganizationDeletion;
      switch (input.kind) {
        case 'scheduled':
          if (input.deleteAt === null) throw new Error('A scheduling carries its deleteAt.');
          [outcome, next] = current.schedule(input.deletionSequence, input.deleteAt);
          break;
        case 'cancelled':
          [outcome, next] = current.cancel(input.deletionSequence);
          break;
        case 'deleted':
          [outcome, next] = current.delete(input.deletionSequence, input.occurredAt);
          break;
      }
      if (outcome === 'applied') {
        if (next.snapshot.webhooksStopped) await store.fenceReceivers(next.isDeleted());
        await store.save(next);
      }
      const erasureEnqueued =
        outcome === 'applied' && next.awaitsErasure() ? await store.enqueueErasure() : false;
      return { outcome, erasureEnqueued };
    });
  }
  // #endregion
}
