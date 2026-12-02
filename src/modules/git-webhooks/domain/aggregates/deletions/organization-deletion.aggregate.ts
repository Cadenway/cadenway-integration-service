import { InvalidOrganizationDeletionError } from '../../errors/deletions/invalid-organization-deletion.error.js';
import type { OrganizationDeletionOutcome } from '../../value-objects/deletions/organization-deletion-outcome.value-object.js';
import type { OrganizationDeletionSnapshot } from '../../value-objects/deletions/organization-deletion-snapshot.value-object.js';

/** Delay before the recovery checks an erasure again: 10 minutes, its own period. */
const erasureCheckMs = 10 * 60 * 1000;

/** Longest delay between two erasure attempts: one day. */
const maxErasureDelayMs = 24 * 60 * 60 * 1000;

/**
 * The deletion state Integration keeps for one organization, ordered by `deletionSequence`
 * ("Ordering of the deletion events" of `asyncapi/organization-service.yaml`, `@cadenway/contracts`
 * 0.56.0):
 *
 * - a scheduling or a cancellation changes the state only when its sequence is greater than the
 *   highest applied, which it then becomes; an older one is `stale` (a cancellation of deletion A
 *   after the scheduling of deletion B, or a scheduling after its own cancellation);
 * - `organization.deleted.v1` is final and wins whatever the sequence applied: it records the
 *   tombstone, and every later event of the organization is `dropped`;
 * - the only state effect of Integration is its inbound webhooks (the `x-consumers` entry of
 *   integration-service there): ignored from the scheduling and after the final deletion, accepted
 *   again at a cancellation.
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
  /** Checks the stored invariants: a tombstone stops the webhooks, an erasure needs a tombstone. */
  private constructor(snapshot: OrganizationDeletionSnapshot) {
    if (!Number.isSafeInteger(snapshot.appliedSequence) || snapshot.appliedSequence < 0) {
      throw new InvalidOrganizationDeletionError('invalid-sequence');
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

  /** Applies `organization.deletion-scheduled.v1`: the inbound webhooks stop. */
  public schedule(sequence: number): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    return this.transition(sequence, true);
  }

  /** Applies `organization.deletion-cancelled.v1`: the inbound webhooks are accepted again. */
  public cancel(sequence: number): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    return this.transition(sequence, false);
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
        deletedAt: at,
      }),
    ];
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

  /** Applies a scheduling or a cancellation by its sequence. */
  private transition(
    sequence: number,
    webhooksStopped: boolean,
  ): readonly [OrganizationDeletionOutcome, OrganizationDeletion] {
    OrganizationDeletion.check(sequence);
    if (this.isDeleted()) return ['dropped', this];
    if (sequence <= this.snapshot.appliedSequence) return ['stale', this];
    return [
      'applied',
      new OrganizationDeletion({ ...this.snapshot, appliedSequence: sequence, webhooksStopped }),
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
