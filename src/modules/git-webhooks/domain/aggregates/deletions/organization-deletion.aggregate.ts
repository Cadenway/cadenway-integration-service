import { InvalidOrganizationDeletionError } from '../../errors/deletions/invalid-organization-deletion.error.js';
import type { AuthoritativeDeletionState } from '../../value-objects/deletions/authoritative-deletion-state.value-object.js';
import type { OrganizationDeletionOutcome } from '../../value-objects/deletions/organization-deletion-outcome.value-object.js';
import type { OrganizationDeletionSnapshot } from '../../value-objects/deletions/organization-deletion-snapshot.value-object.js';
import type { StopReconciliationOutcome } from '../../value-objects/deletions/stop-reconciliation-outcome.value-object.js';

/** Delay before the recovery checks an erasure again: 10 minutes, its own period. */
const erasureCheckMs = 10 * 60 * 1000;

/** Longest delay between two erasure attempts: one day. */
const maxErasureDelayMs = 24 * 60 * 60 * 1000;

/**
 * The deletion state Integration keeps for one organization, ordered by `deletionSequence`
 * ("Ordering of the deletion events" and "Reconciliation of the stops" of
 * `asyncapi/organization-service.yaml`, `@cadenway/contracts` 0.57.0):
 *
 * - a scheduling or a cancellation changes the state only when its sequence is greater than the
 *   highest applied, which it then becomes; an older one is `stale` (a cancellation of deletion A
 *   after the scheduling of deletion B, or a scheduling after its own cancellation);
 * - `organization.deleted.v1` is final and wins whatever the sequence applied: it records the
 *   tombstone, and every later event of the organization is `dropped`;
 * - the only state effect of Integration is its inbound webhooks (the `x-consumers` entry of
 *   integration-service there): ignored from the scheduling and after the final deletion, accepted
 *   again at a cancellation;
 * - a stop is reconciled against the state organization-service answers (`reconcileStop`): an
 *   `active` state at least as recent releases it as a cancellation, a newer `pending-deletion` is
 *   applied as its scheduling, and `deleted` records a durable final-deletion fence that drops every
 *   later scheduling or cancellation whatever its sequence, while `organization.deleted.v1` and the
 *   tombstone export still apply; the fence is not the tombstone, which the answer cannot provide.
 *
 * An unfinished erasure is resumed by the recovery of missed deletions, independently of its
 * export cursor and once the queue gave up on the job: each new job is an attempt, and the next
 * check waits 10 minutes after the first attempt, doubling up to a day, so a failing erasure does
 * not hold back the others (review of Cadenway/cadenway-integration-service#37).
 *
 * Immutable: each transition returns the next state.
 */
export class OrganizationDeletion {
  // #region Properties
  /** The state, as stored. */
  public readonly snapshot: OrganizationDeletionSnapshot;
  // #endregion

  // #region Constructor
  /**
   * Checks the stored invariants: a tombstone stops the webhooks, an erasure needs a tombstone, a
   * final sequence needs the fence, and the `deleteAt` of a stop is kept only while a scheduling
   * stops the webhooks. A fence without stop is accepted: the previous version, which ignores the
   * fence, can still apply a late cancellation during a rolling replacement, and the admission
   * reads the fence as a stop.
   */
  private constructor(snapshot: OrganizationDeletionSnapshot) {
    if (!Number.isSafeInteger(snapshot.appliedSequence) || snapshot.appliedSequence < 0) {
      throw new InvalidOrganizationDeletionError('invalid-sequence');
    }
    if (snapshot.finalDeletionSequence !== null) {
      OrganizationDeletion.check(snapshot.finalDeletionSequence);
      if (!snapshot.finalDeletionObserved) {
        throw new InvalidOrganizationDeletionError('invalid-state');
      }
    }
    if (snapshot.deletedAt !== null && !snapshot.webhooksStopped) {
      throw new InvalidOrganizationDeletionError('invalid-state');
    }
    if (snapshot.erasedAt !== null && snapshot.deletedAt === null) {
      throw new InvalidOrganizationDeletionError('invalid-state');
    }
    if (!Number.isSafeInteger(snapshot.erasureAttempts) || snapshot.erasureAttempts < 0) {
      throw new InvalidOrganizationDeletionError('invalid-state');
    }
    if (snapshot.nextErasureAttemptAt !== null && snapshot.deletedAt === null) {
      throw new InvalidOrganizationDeletionError('invalid-state');
    }
    if (
      snapshot.stopDeleteAt !== null &&
      (!snapshot.webhooksStopped || snapshot.deletedAt !== null)
    ) {
      throw new InvalidOrganizationDeletionError('invalid-state');
    }
    this.snapshot = snapshot;
  }
  // #endregion

  // #region Methods
  /** The state of an organization no deletion event reached yet. */
  public static initial(organizationId: string): OrganizationDeletion {
    return new OrganizationDeletion({
      organizationId,
      appliedSequence: 0,
      webhooksStopped: false,
      stopDeleteAt: null,
      finalDeletionObserved: false,
      finalDeletionSequence: null,
      deletedAt: null,
      erasedAt: null,
      erasureAttempts: 0,
      nextErasureAttemptAt: null,
    });
  }

  /** Rebuilds a stored state, refusing one that breaks an invariant. */
  public static restore(snapshot: OrganizationDeletionSnapshot): OrganizationDeletion {
    return new OrganizationDeletion(snapshot);
  }

  /** Whether the organization is deleted for good (its tombstone exists). */
  public isDeleted(): boolean {
    return this.snapshot.deletedAt !== null;
  }

  /** Whether the erasure of its Git data still has to run. */
  public awaitsErasure(): boolean {
    return this.snapshot.deletedAt !== null && this.snapshot.erasedAt === null;
  }

  /**
   * Whether the final deletion is known, from the tombstone or from the fence a `deleted` answer
   * of the state lookup recorded: every later scheduling or cancellation is dropped.
   */
  public isFinal(): boolean {
    return this.isDeleted() || this.snapshot.finalDeletionObserved;
  }

  /**
   * Whether the state holds a stop the reconciliation checks: webhooks stopped by a scheduling,
   * with neither tombstone nor fence, whether or not its `deleteAt` was recorded.
   */
  public awaitsReconciliation(): boolean {
    return this.snapshot.webhooksStopped && !this.isFinal();
  }

  /**
   * Applies `organization.deletion-scheduled.v1`, or a scheduling listed by the pending deletions
   * export: the inbound webhooks stop, until a newer cancellation or the reconciliation of the stop.
   *
   * @param sequence - Its `deletionSequence`.
   * @param deleteAt - Its `deleteAt`, when the organization was to be deleted.
   */
  public schedule(
    sequence: number,
    deleteAt: Date,
  ): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    return this.transition(sequence, deleteAt);
  }

  /** Applies `organization.deletion-cancelled.v1`: the inbound webhooks are accepted again. */
  public cancel(sequence: number): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    return this.transition(sequence, null);
  }

  /**
   * Applies `organization.deleted.v1`, or its tombstone found in the export of organization-service:
   * final whatever the sequence applied; a second one changes nothing.
   *
   * @param sequence - Its `deletionSequence`, or `null` for a tombstone of the export, which has
   * none.
   * @param at - When the organization was deleted.
   */
  public delete(
    sequence: number | null,
    at: Date,
  ): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    if (sequence !== null) OrganizationDeletion.check(sequence);
    if (this.isDeleted()) return ['dropped', this];
    return [
      'applied',
      new OrganizationDeletion({
        ...this.snapshot,
        appliedSequence: Math.max(this.snapshot.appliedSequence, sequence ?? 0),
        webhooksStopped: true,
        stopDeleteAt: null,
        deletedAt: at,
      }),
    ];
  }

  /**
   * Reconciles the stop against the state organization-service answered for the organization
   * (step 2 of "Reconciliation of the stops"), decided against the state held now, so an event
   * applied since the answer was read wins:
   *
   * - `active` with a sequence at least the applied one releases the stop, recorded as the
   *   cancellation of that sequence;
   * - `pending-deletion` with a greater sequence is applied as its scheduling: the stop stays with
   *   its `deleteAt` and sequence;
   * - `deleted` keeps the stop and records the final-deletion fence, with its sequence when known;
   *   the tombstone still comes only from `organization.deleted.v1` or the tombstone export;
   * - any other answer, or a state that no longer awaits reconciliation, changes nothing.
   */
  public reconcileStop(
    state: AuthoritativeDeletionState,
  ): readonly [StopReconciliationOutcome, OrganizationDeletion] {
    if (!this.awaitsReconciliation()) return ['kept', this];
    const applied = this.snapshot.appliedSequence;
    switch (state.status) {
      case 'active':
        if (!Number.isSafeInteger(state.sequence) || state.sequence < 0) {
          throw new InvalidOrganizationDeletionError('invalid-sequence');
        }
        if (state.sequence < applied) return ['kept', this];
        return [
          'released',
          new OrganizationDeletion({
            ...this.snapshot,
            appliedSequence: state.sequence,
            webhooksStopped: false,
            stopDeleteAt: null,
          }),
        ];
      case 'pending-deletion': {
        const [outcome, next] = this.transition(state.sequence, state.deleteAt);
        return [outcome === 'applied' ? 'rescheduled' : 'kept', next];
      }
      case 'deleted':
        if (state.sequence !== null) OrganizationDeletion.check(state.sequence);
        return [
          'fenced',
          new OrganizationDeletion({
            ...this.snapshot,
            finalDeletionObserved: true,
            finalDeletionSequence: state.sequence,
          }),
        ];
    }
  }

  /** Records the end of the erasure; it needs the tombstone and happens once. */
  public finishErasure(at: Date): OrganizationDeletion {
    if (!this.isDeleted()) throw new InvalidOrganizationDeletionError('not-deleted');
    if (this.snapshot.erasedAt !== null) return this;
    return new OrganizationDeletion({ ...this.snapshot, erasedAt: at, nextErasureAttemptAt: null });
  }

  /**
   * Records a new erasure attempt queued by the recovery at `now`, and when to check it again.
   * Returns the attempt number, which names the new job.
   */
  public retryErasure(now: Date): readonly [number, OrganizationDeletion] {
    if (!this.awaitsErasure()) throw new InvalidOrganizationDeletionError('not-deleted');
    const attempt = this.snapshot.erasureAttempts + 1;
    const delay = Math.min(erasureCheckMs * 2 ** Math.min(attempt - 1, 16), maxErasureDelayMs);
    return [
      attempt,
      new OrganizationDeletion({
        ...this.snapshot,
        erasureAttempts: attempt,
        nextErasureAttemptAt: new Date(now.getTime() + delay),
      }),
    ];
  }

  /** Checks a still running erasure again 10 minutes after `now`, without a new attempt. */
  public postponeErasureCheck(now: Date): OrganizationDeletion {
    if (!this.awaitsErasure()) throw new InvalidOrganizationDeletionError('not-deleted');
    return new OrganizationDeletion({
      ...this.snapshot,
      nextErasureAttemptAt: new Date(now.getTime() + erasureCheckMs),
    });
  }

  /** Applies a scheduling (with its `deleteAt`) or a cancellation (null) by its sequence. */
  private transition(
    sequence: number,
    stopDeleteAt: Date | null,
  ): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    OrganizationDeletion.check(sequence);
    if (this.isFinal()) return ['dropped', this];
    if (sequence <= this.snapshot.appliedSequence) return ['stale', this];
    return [
      'applied',
      new OrganizationDeletion({
        ...this.snapshot,
        appliedSequence: sequence,
        webhooksStopped: stopDeleteAt !== null,
        stopDeleteAt,
      }),
    ];
  }

  /** A `deletionSequence` is a positive integer (`minimum: 1` in the contract). */
  private static check(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new InvalidOrganizationDeletionError('invalid-sequence');
    }
  }
  // #endregion
}
