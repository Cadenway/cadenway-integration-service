import { describe, expect, it } from 'vitest';

import { InvalidOrganizationDeletionError } from '../../errors/deletions/invalid-organization-deletion.error.js';
import { OrganizationDeletion } from './organization-deletion.aggregate.js';

const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const deletedAt = new Date('2027-01-01T10:00:00Z');
const deleteAt = new Date('2027-01-31T10:00:00Z');

describe('OrganizationDeletion', () => {
  it('stops the webhooks at a newer scheduling and accepts them again at a newer cancellation', () => {
    const [scheduled, stopped] = OrganizationDeletion.initial(atelierNord).schedule(1, deleteAt);
    expect(scheduled).toBe('applied');
    expect(stopped.snapshot).toMatchObject({ appliedSequence: 1, webhooksStopped: true });

    const [cancelled, resumed] = stopped.cancel(2);
    expect(cancelled).toBe('applied');
    expect(resumed.snapshot).toMatchObject({ appliedSequence: 2, webhooksStopped: false });
  });

  it('ignores a scheduling that arrives after its own cancellation', () => {
    const [, cancelled] = OrganizationDeletion.initial(atelierNord).cancel(2);
    const [outcome, state] = cancelled.schedule(1, deleteAt);

    expect(outcome).toBe('stale');
    expect(state.snapshot).toMatchObject({ appliedSequence: 2, webhooksStopped: false });
  });

  it('ignores the cancellation of an older deletion after the scheduling of a newer one', () => {
    const [, rescheduled] = OrganizationDeletion.initial(atelierNord).schedule(3, deleteAt);
    const [outcome, state] = rescheduled.cancel(2);

    expect(outcome).toBe('stale');
    expect(state.snapshot.webhooksStopped).toBe(true);
  });

  it('treats a redelivered transition as stale', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(1, deleteAt);
    expect(stopped.schedule(1, deleteAt)[0]).toBe('stale');
  });

  it('applies the final deletion whatever the sequence applied and drops every later event', () => {
    const [, cancelled] = OrganizationDeletion.initial(atelierNord).cancel(4);
    const [outcome, deleted] = cancelled.delete(3, deletedAt);

    expect(outcome).toBe('applied');
    expect(deleted.snapshot).toEqual({
      organizationId: atelierNord,
      appliedSequence: 4,
      webhooksStopped: true,
      stopDeleteAt: null,
      deletedAt,
      erasedAt: null,
      erasureAttempts: 0,
      nextErasureAttemptAt: null,
    });
    expect(deleted.awaitsErasure()).toBe(true);
    expect(deleted.cancel(9)).toEqual(['dropped', deleted]);
    expect(deleted.schedule(9, deleteAt)).toEqual(['dropped', deleted]);
    expect(deleted.delete(5, new Date('2027-02-01T00:00:00Z'))).toEqual(['dropped', deleted]);
  });

  it('records a tombstone of the export, which carries no sequence', () => {
    const [outcome, deleted] = OrganizationDeletion.initial(atelierNord).delete(null, deletedAt);

    expect(outcome).toBe('applied');
    expect(deleted.snapshot).toMatchObject({ appliedSequence: 0, deletedAt });
  });

  it('finishes the erasure once, and only after the tombstone', () => {
    const erasedAt = new Date('2027-01-01T10:05:00Z');
    expect(() => OrganizationDeletion.initial(atelierNord).finishErasure(erasedAt)).toThrow(
      InvalidOrganizationDeletionError,
    );
    const [, deleted] = OrganizationDeletion.initial(atelierNord).delete(1, deletedAt);
    const erased = deleted.finishErasure(erasedAt);

    expect(erased.awaitsErasure()).toBe(false);
    expect(erased.finishErasure(new Date('2027-02-01T00:00:00Z'))).toBe(erased);
  });

  it('spaces the erasure attempts of the recovery from 10 minutes, doubling up to a day', () => {
    const now = new Date('2027-01-01T12:00:00Z');
    const [, deleted] = OrganizationDeletion.initial(atelierNord).delete(1, deletedAt);
    const [first, once] = deleted.retryErasure(now);
    const [second, twice] = once.retryErasure(now);

    expect(first).toBe(1);
    expect(once.snapshot.nextErasureAttemptAt).toEqual(new Date('2027-01-01T12:10:00Z'));
    expect(second).toBe(2);
    expect(twice.snapshot.nextErasureAttemptAt).toEqual(new Date('2027-01-01T12:20:00Z'));
    let many = twice;
    for (let attempt = 0; attempt < 20; attempt += 1) [, many] = many.retryErasure(now);
    expect(many.snapshot.nextErasureAttemptAt).toEqual(new Date('2027-01-02T12:00:00Z'));

    const postponed = once.postponeErasureCheck(now);
    expect(postponed.snapshot).toMatchObject({
      erasureAttempts: 1,
      nextErasureAttemptAt: new Date('2027-01-01T12:10:00Z'),
    });
    const erased = postponed.finishErasure(now);
    expect(erased.snapshot.nextErasureAttemptAt).toBeNull();
    expect(() => erased.retryErasure(now)).toThrow(InvalidOrganizationDeletionError);
    expect(() => OrganizationDeletion.initial(atelierNord).postponeErasureCheck(now)).toThrow(
      InvalidOrganizationDeletionError,
    );
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    'refuses the deletion sequence %s',
    (sequence) => {
      expect(() => OrganizationDeletion.initial(atelierNord).schedule(sequence, deleteAt)).toThrow(
        InvalidOrganizationDeletionError,
      );
    },
  );

  it('refuses a stored state that breaks an invariant', () => {
    const base = OrganizationDeletion.initial(atelierNord).snapshot;
    expect(() => OrganizationDeletion.restore({ ...base, deletedAt })).toThrow(
      InvalidOrganizationDeletionError,
    );
    expect(() => OrganizationDeletion.restore({ ...base, erasedAt: deletedAt })).toThrow(
      InvalidOrganizationDeletionError,
    );
    expect(() =>
      OrganizationDeletion.restore({ ...base, nextErasureAttemptAt: deletedAt }),
    ).toThrow(InvalidOrganizationDeletionError);
    expect(() => OrganizationDeletion.restore({ ...base, erasureAttempts: -1 })).toThrow(
      InvalidOrganizationDeletionError,
    );
  });

  it('keeps the deleteAt of the stop and releases it only after a full scan a day after it', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(4, deleteAt);
    expect(stopped.snapshot).toMatchObject({ webhooksStopped: true, stopDeleteAt: deleteAt });

    expect(stopped.releaseExpiredStop(new Date('2027-02-01T09:59:59.999Z'))).toBe(stopped);
    const released = stopped.releaseExpiredStop(new Date('2027-02-01T10:00:00Z'));
    expect(released.snapshot).toMatchObject({
      appliedSequence: 4,
      webhooksStopped: false,
      stopDeleteAt: null,
    });
    expect(released.releaseExpiredStop(new Date('2027-03-01T00:00:00Z'))).toBe(released);
    expect(released.schedule(4, deleteAt)[0]).toBe('stale');
    expect(released.schedule(5, deleteAt)[1].snapshot).toMatchObject({ webhooksStopped: true });
    const [outcome, deleted] = released.delete(null, deletedAt);
    expect(outcome).toBe('applied');
    expect(deleted.snapshot).toMatchObject({
      webhooksStopped: true,
      stopDeleteAt: null,
      deletedAt,
    });
  });

  it('keeps no stop once cancelled or deleted, nor on a stored state that breaks it', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(1, deleteAt);
    const [, cancelled] = stopped.cancel(2);
    const [, deleted] = stopped.delete(2, deletedAt);

    expect(cancelled.snapshot).toMatchObject({ webhooksStopped: false, stopDeleteAt: null });
    expect(deleted.snapshot.stopDeleteAt).toBeNull();
    expect(deleted.releaseExpiredStop(new Date('2027-06-01T00:00:00Z'))).toBe(deleted);
    expect(() =>
      OrganizationDeletion.restore({ ...cancelled.snapshot, stopDeleteAt: deleteAt }),
    ).toThrow(InvalidOrganizationDeletionError);
    expect(() =>
      OrganizationDeletion.restore({ ...deleted.snapshot, stopDeleteAt: deleteAt }),
    ).toThrow(InvalidOrganizationDeletionError);
    // A stop recorded before its deleteAt was kept stays until a cancellation or the deletion.
    const legacy = OrganizationDeletion.restore({ ...stopped.snapshot, stopDeleteAt: null });
    expect(legacy.releaseExpiredStop(new Date('2027-06-01T00:00:00Z'))).toBe(legacy);
  });
});
