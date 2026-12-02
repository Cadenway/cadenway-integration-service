import {
  eventSchemas,
  ORGANIZATION_DELETED_V1,
  ORGANIZATION_DELETION_CANCELLED_V1,
  ORGANIZATION_DELETION_SCHEDULED_V1,
} from '@cadenway/contracts/events/organization-service';
import { requireOrganizationId } from '@cadenway/nest-common';
import type { EventConsumers } from '@cadenway/nest-messaging';
import type { OnApplicationBootstrap } from '@nestjs/common';

import type { ApplyOrganizationDeletionEventInput } from '../../../../application/use-cases/commands/deletions/apply-organization-deletion-event/apply-organization-deletion-event.input.js';
import type { ApplyOrganizationDeletionEvent } from '../../../../application/use-cases/commands/deletions/apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';

/** The fields the three deletion events share. */
interface DeletionEvent {
  // #region Properties
  /** The organization of the event. */
  readonly organizationId: string;

  /** Its position among the deletion transitions of the organization. */
  readonly deletionSequence: number;

  /** When organization-service committed the transition. */
  readonly occurredAt: string;

  /** When the organization is to be deleted, on a scheduling only. */
  readonly deleteAt?: string;
  // #endregion
}

/**
 * Subscribes the deletion state to the three deletion events of organization-service
 * (`asyncapi/organization-service.yaml`), one durable consumer of `EVENTS` each, filtered on its
 * subject: `integration-service__organization-deletion-scheduled`,
 * `integration-service__organization-deletion-cancelled` and
 * `integration-service__organization-deleted`. The handler names are those the NATS grants of the
 * `integration` user allow in cadenway-ops: they must not change. The module registers it only
 * while `INTEGRATION_ORGANIZATION_DELETION_ENABLED` is on.
 *
 * Each consumer reads the whole history (`deliverPolicy: 'all'`); the deduplicator of the kit
 * applies each event id once in the tenant transaction of its organization, which the use case
 * joins. A failure is retried with a fixed diagnostic.
 */
export class OrganizationDeletionEventsHandler implements OnApplicationBootstrap {
  // #region Constructor
  /** Binds the event consumers and the use case. */
  public constructor(
    private readonly consumers: Pick<EventConsumers, 'subscribe'>,
    private readonly command: Pick<ApplyOrganizationDeletionEvent, 'execute'>,
  ) {}
  // #endregion

  // #region Methods
  /** Registers the three consumers. */
  public async onApplicationBootstrap(): Promise<void> {
    await this.consumers.subscribe({
      handler: 'organization-deletion-scheduled',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_SCHEDULED_V1,
      deliverPolicy: 'all',
      handle: (event, { signal }) => this.handle('scheduled', event, signal),
    });
    await this.consumers.subscribe({
      handler: 'organization-deletion-cancelled',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETION_CANCELLED_V1,
      deliverPolicy: 'all',
      handle: (event, { signal }) => this.handle('cancelled', event, signal),
    });
    await this.consumers.subscribe({
      handler: 'organization-deleted',
      schemas: eventSchemas,
      event: ORGANIZATION_DELETED_V1,
      deliverPolicy: 'all',
      handle: (event, { signal }) => this.handle('deleted', event, signal),
    });
  }

  /** Checks the tenant of the broker context and applies the event. */
  private async handle(
    kind: ApplyOrganizationDeletionEventInput['kind'],
    event: DeletionEvent,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const organizationId = requireOrganizationId();
    if (organizationId !== event.organizationId.toLowerCase()) {
      throw new Error('Organization deletion tenant does not match its verified broker context.');
    }
    try {
      await this.command.execute({
        kind,
        organizationId,
        deletionSequence: event.deletionSequence,
        occurredAt: new Date(event.occurredAt),
        deleteAt: event.deleteAt === undefined ? null : new Date(event.deleteAt),
      });
    } catch {
      throw new Error('Organization deletion event did not apply.');
    }
  }
  // #endregion
}
