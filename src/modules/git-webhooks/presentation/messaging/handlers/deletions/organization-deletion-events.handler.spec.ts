import {
  eventSchemas,
  ORGANIZATION_DELETED_V1,
  ORGANIZATION_DELETION_CANCELLED_V1,
  ORGANIZATION_DELETION_SCHEDULED_V1,
} from '@cadenway/contracts/events/organization-service';
import { runWithOrganizationContext } from '@cadenway/nest-common';
import type { EventConsumers, EventContext } from '@cadenway/nest-messaging';
import { describe, expect, it, vi } from 'vitest';

import type { ApplyOrganizationDeletionEvent } from '../../../../application/use-cases/commands/deletions/apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { OrganizationDeletionEventsHandler } from './organization-deletion-events.handler.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const camilleMartin = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30';
const deletionId = '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f11';

const scheduled = eventSchemas[ORGANIZATION_DELETION_SCHEDULED_V1].parse({
  id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f21',
  occurredAt: '2026-12-02T10:00:00Z',
  organizationId: atelierNord,
  actor: { type: 'user', id: camilleMartin },
  version: 5,
  deletionId,
  deletionSequence: 1,
  deleteAt: '2027-01-01T10:00:00Z',
  organization: { name: 'Atelier Nord' },
});
const cancelled = eventSchemas[ORGANIZATION_DELETION_CANCELLED_V1].parse({
  id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f22',
  occurredAt: '2026-12-05T08:30:00Z',
  organizationId: atelierNord,
  actor: { type: 'user', id: camilleMartin },
  version: 6,
  deletionId,
  deletionSequence: 2,
});
const deleted = eventSchemas[ORGANIZATION_DELETED_V1].parse({
  id: '019a7a10-2b3c-7d4e-8f5a-6b7c8d9e0f23',
  occurredAt: '2027-01-01T10:00:00Z',
  organizationId: atelierNord,
  actor: { type: 'system', id: 'organization-service' },
  version: 8,
  deletionId,
  deletionSequence: 4,
  ownerUserId: camilleMartin,
  organization: { name: 'Atelier Nord' },
});

function inTenant<T>(tenant: string, work: () => T): T {
  return runWithOrganizationContext(
    {
      organizationId: tenant,
      actor: { type: 'system', id: 'organization-service' },
      role: null,
      scopes: [],
    },
    work,
  );
}

async function setup() {
  const subscribe = vi.fn<EventConsumers['subscribe']>().mockResolvedValue(undefined);
  const execute = vi
    .fn<ApplyOrganizationDeletionEvent['execute']>()
    .mockResolvedValue({ outcome: 'applied', erasureEnqueued: false });
  await new OrganizationDeletionEventsHandler({ subscribe }, { execute }).onApplicationBootstrap();
  const controller = new AbortController();
  const delivery: EventContext = {
    deliveryCount: 1,
    streamSequence: 1,
    redelivered: false,
    claimVersion: vi.fn().mockResolvedValue(true),
    signal: controller.signal,
  };
  const subscription = (index: number) => {
    const found = subscribe.mock.calls[index]?.[0];
    if (found === undefined) throw new Error('Missing organization deletion subscription.');
    return found;
  };
  return { subscribe, subscription, execute, delivery, controller };
}

describe('OrganizationDeletionEventsHandler', () => {
  it('subscribes the three durable consumers the broker grants, from the whole history', async () => {
    const { subscribe } = await setup();

    expect(subscribe.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({
        handler: 'organization-deletion-scheduled',
        event: ORGANIZATION_DELETION_SCHEDULED_V1,
        schemas: eventSchemas,
        deliverPolicy: 'all',
      }),
      expect.objectContaining({
        handler: 'organization-deletion-cancelled',
        event: ORGANIZATION_DELETION_CANCELLED_V1,
        deliverPolicy: 'all',
      }),
      expect.objectContaining({
        handler: 'organization-deleted',
        event: ORGANIZATION_DELETED_V1,
        deliverPolicy: 'all',
      }),
    ]);
  });

  it('applies each event by its deletion sequence in its verified tenant', async () => {
    const { subscription, execute, delivery } = await setup();

    await inTenant(atelierNord, () => subscription(0).handle(scheduled, delivery));
    await inTenant(atelierNord, () => subscription(1).handle(cancelled, delivery));
    await inTenant(atelierNord, () => subscription(2).handle(deleted, delivery));

    expect(execute.mock.calls).toEqual([
      [
        {
          kind: 'scheduled',
          organizationId: atelierNord,
          deletionSequence: 1,
          occurredAt: new Date('2026-12-02T10:00:00Z'),
          deleteAt: new Date('2027-01-01T10:00:00Z'),
        },
      ],
      [
        {
          kind: 'cancelled',
          organizationId: atelierNord,
          deletionSequence: 2,
          occurredAt: new Date('2026-12-05T08:30:00Z'),
          deleteAt: null,
        },
      ],
      [
        {
          kind: 'deleted',
          organizationId: atelierNord,
          deletionSequence: 4,
          occurredAt: new Date('2027-01-01T10:00:00Z'),
          deleteAt: null,
        },
      ],
    ]);
  });

  it('refuses a tenant mismatch and an expired delivery, and hides failure details', async () => {
    const { subscription, execute, delivery, controller } = await setup();

    await expect(
      inTenant('01938f6e-0000-7000-8000-000000000002', () =>
        subscription(2).handle(deleted, delivery),
      ),
    ).rejects.toThrow('Organization deletion tenant does not match its verified broker context.');
    execute.mockRejectedValueOnce(new Error('private database diagnostics'));
    await expect(
      inTenant(atelierNord, () => subscription(2).handle(deleted, delivery)),
    ).rejects.toThrow(/^Organization deletion event did not apply\.$/u);
    controller.abort(new Error('expired delivery'));
    await expect(
      inTenant(atelierNord, () => subscription(0).handle(scheduled, delivery)),
    ).rejects.toThrow('expired delivery');
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
