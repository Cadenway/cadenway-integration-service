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
      finalDeletionObserved: false,
      finalDeletionSequence: null,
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
    expect(() => OrganizationDeletion.restore({ ...base, finalDeletionSequence: 3 })).toThrow(
      InvalidOrganizationDeletionError,
    );
    expect(() =>
      OrganizationDeletion.restore({
        ...base,
        finalDeletionObserved: true,
        finalDeletionSequence: 0,
      }),
    ).toThrow(InvalidOrganizationDeletionError);
  });

  describe('reconcileStop', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(3, deleteAt);
    const newerDeleteAt = new Date('2027-03-01T10:00:00Z');

    it('releases the stop on an active state at least as recent, recording it as the cancellation', () => {
      for (const sequence of [3, 4]) {
        const [outcome, released] = stopped.reconcileStop({ status: 'active', sequence });
        expect(outcome).toBe('released');
        expect(released.snapshot).toMatchObject({
          appliedSequence: sequence,
          webhooksStopped: false,
          stopDeleteAt: null,
        });
        // A late cancellation or scheduling with the reconciled sequence is stale.
        expect(released.cancel(sequence)[0]).toBe('stale');
        expect(released.schedule(sequence, deleteAt)[0]).toBe('stale');
      }
    });

    it('keeps the stop on an active state older than the applied sequence', () => {
      expect(stopped.reconcileStop({ status: 'active', sequence: 2 })).toEqual(['kept', stopped]);
    });

    it('applies a newer pending deletion as its scheduling, so an older cancellation stays stale', () => {
      const [outcome, rescheduled] = stopped.reconcileStop({
        status: 'pending-deletion',
        sequence: 5,
        deleteAt: newerDeleteAt,
      });
      expect(outcome).toBe('rescheduled');
      expect(rescheduled.snapshot).toMatchObject({
        appliedSequence: 5,
        webhooksStopped: true,
        stopDeleteAt: newerDeleteAt,
      });
      expect(rescheduled.cancel(4)[0]).toBe('stale');
    });

    it('keeps the stop and records nothing on a pending deletion not newer than the applied one', () => {
      for (const sequence of [2, 3]) {
        expect(
          stopped.reconcileStop({ status: 'pending-deletion', sequence, deleteAt: newerDeleteAt }),
        ).toEqual(['kept', stopped]);
      }
    });

    it('records the final-deletion fence on a deleted state, keeping the stop without tombstone', () => {
      for (const sequence of [null, 2, 8]) {
        const [outcome, fenced] = stopped.reconcileStop({ status: 'deleted', sequence });
        expect(outcome).toBe('fenced');
        expect(fenced.snapshot).toMatchObject({
          appliedSequence: 3,
          webhooksStopped: true,
          finalDeletionObserved: true,
          finalDeletionSequence: sequence,
          deletedAt: null,
        });
        expect(fenced.isFinal()).toBe(true);
        expect(fenced.awaitsErasure()).toBe(false);
        // Every later scheduling or cancellation is dropped, whatever its sequence.
        expect(fenced.cancel(99)).toEqual(['dropped', fenced]);
        expect(fenced.schedule(99, deleteAt)).toEqual(['dropped', fenced]);
        // The final deletion and the tombstone of the export still apply.
        const [deleted, tombstone] = fenced.delete(9, deletedAt);
        expect(deleted).toBe('applied');
        expect(tombstone.awaitsErasure()).toBe(true);
        expect(fenced.delete(null, deletedAt)[0]).toBe('applied');
        // A fenced stop is no longer reconciled.
        expect(fenced.reconcileStop({ status: 'active', sequence: 99 })).toEqual(['kept', fenced]);
      }
    });

    it('changes nothing when no stop awaits reconciliation', () => {
      const [, cancelled] = stopped.cancel(4);
      const [, deleted] = stopped.delete(4, deletedAt);
      for (const state of [OrganizationDeletion.initial(atelierNord), cancelled, deleted]) {
        expect(state.reconcileStop({ status: 'active', sequence: 9 })).toEqual(['kept', state]);
        expect(state.reconcileStop({ status: 'deleted', sequence: null })).toEqual(['kept', state]);
      }
    });

    it('reconciles a stop recorded without its deleteAt the same way', () => {
      const legacy = OrganizationDeletion.restore({ ...stopped.snapshot, stopDeleteAt: null });
      expect(legacy.awaitsReconciliation()).toBe(true);
      expect(legacy.reconcileStop({ status: 'active', sequence: 4 })[0]).toBe('released');
    });

    it('refuses an invalid sequence in the answer', () => {
      expect(() => stopped.reconcileStop({ status: 'active', sequence: -1 })).toThrow(
        InvalidOrganizationDeletionError,
      );
      expect(() => stopped.reconcileStop({ status: 'deleted', sequence: 0 })).toThrow(
        InvalidOrganizationDeletionError,
      );
    });
  });

  it('loads a fence the previous version unstopped, which still drops later transitions', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(1, deleteAt);
    const [, fenced] = stopped.reconcileStop({ status: 'deleted', sequence: null });
    const unstopped = OrganizationDeletion.restore({
      ...fenced.snapshot,
      webhooksStopped: false,
      stopDeleteAt: null,
    });
    expect(unstopped.schedule(5, deleteAt)[0]).toBe('dropped');
    expect(unstopped.delete(null, deletedAt)[1].snapshot.webhooksStopped).toBe(true);
  });

  it('keeps no stop once cancelled or deleted, nor on a stored state that breaks it', () => {
    const [, stopped] = OrganizationDeletion.initial(atelierNord).schedule(1, deleteAt);
    const [, cancelled] = stopped.cancel(2);
    const [, deleted] = stopped.delete(2, deletedAt);

    expect(stopped.snapshot).toMatchObject({ webhooksStopped: true, stopDeleteAt: deleteAt });
    expect(cancelled.snapshot).toMatchObject({ webhooksStopped: false, stopDeleteAt: null });
    expect(deleted.snapshot.stopDeleteAt).toBeNull();
    expect(() =>
      OrganizationDeletion.restore({ ...cancelled.snapshot, stopDeleteAt: deleteAt }),
    ).toThrow(InvalidOrganizationDeletionError);
    expect(() =>
      OrganizationDeletion.restore({ ...deleted.snapshot, stopDeleteAt: deleteAt }),
    ).toThrow(InvalidOrganizationDeletionError);
  });
});
