import { describe, expect, it } from 'vitest';

import { atelierNord, InMemoryOrganizationDeletions } from '../organization-deletion.fixture.js';
import { ApplyOrganizationDeletionEvent } from './apply-organization-deletion-event.use-case.js';

const occurredAt = new Date('2027-01-01T10:00:00Z');

function setup() {
  const work = new InMemoryOrganizationDeletions();
  const apply = new ApplyOrganizationDeletionEvent(work);
  const event = (kind: 'scheduled' | 'cancelled' | 'deleted', deletionSequence: number) =>
    apply.execute({
      kind,
      organizationId: atelierNord,
      deletionSequence,
      occurredAt,
      deleteAt: kind === 'scheduled' ? new Date('2027-01-31T10:00:00Z') : null,
    });
  const stopped = () => work.states.get(atelierNord)?.snapshot.webhooksStopped;
  return { work, event, stopped };
}

describe('ApplyOrganizationDeletionEvent', () => {
  it('stops the webhooks at the scheduling, fencing the receivers, and resumes at the cancellation', async () => {
    const { work, event, stopped } = setup();

    expect(await event('scheduled', 1)).toEqual({ outcome: 'applied', erasureEnqueued: false });
    expect(stopped()).toBe(true);
    expect(work.fences).toEqual([{ organizationId: atelierNord, retire: false }]);

    expect(await event('cancelled', 2)).toEqual({ outcome: 'applied', erasureEnqueued: false });
    expect(stopped()).toBe(false);
    expect(work.fences).toHaveLength(1);
  });

  it('keeps the webhooks accepted when the cancellation arrives before its scheduling', async () => {
    const { event, stopped } = setup();

    await event('cancelled', 2);
    expect(await event('scheduled', 1)).toEqual({ outcome: 'stale', erasureEnqueued: false });
    expect(stopped()).toBe(false);
  });

  it('applies the final deletion over a newer cancellation, retires the receivers and queues the erasure once', async () => {
    const { work, event, stopped } = setup();

    await event('cancelled', 4);
    expect(await event('deleted', 3)).toEqual({ outcome: 'applied', erasureEnqueued: true });
    expect(stopped()).toBe(true);
    expect(work.fences).toEqual([{ organizationId: atelierNord, retire: true }]);
    expect(work.states.get(atelierNord)?.snapshot.deletedAt).toEqual(occurredAt);

    expect(await event('deleted', 3)).toEqual({ outcome: 'dropped', erasureEnqueued: false });
    expect(await event('cancelled', 9)).toEqual({ outcome: 'dropped', erasureEnqueued: false });
    expect(stopped()).toBe(true);
    expect(work.fences).toHaveLength(1);
  });

  it('drops late transitions after the final-deletion fence but applies the final event and its side effects', async () => {
    const { work, event } = setup();
    await event('scheduled', 1);
    const stopped = work.states.get(atelierNord);
    if (stopped === undefined) throw new Error('The stop was not recorded.');
    work.states.set(atelierNord, stopped.reconcileStop({ status: 'deleted', sequence: null })[1]);
    expect(await event('cancelled', 99)).toEqual({ outcome: 'dropped', erasureEnqueued: false });
    expect(await event('scheduled', 100)).toEqual({ outcome: 'dropped', erasureEnqueued: false });
    expect(await event('deleted', 3)).toEqual({ outcome: 'applied', erasureEnqueued: true });
    expect(work.fences.at(-1)).toEqual({ organizationId: atelierNord, retire: true });
    expect(work.states.get(atelierNord)?.snapshot.deletedAt).toEqual(occurredAt);
  });
});
