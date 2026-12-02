import type { DatabaseSchema, TransactionScope } from '@cadenway/nest-common/database';
import { and, eq, sql } from 'drizzle-orm';

import { OrganizationDeletion } from '../../../../../domain/aggregates/deletions/organization-deletion.aggregate.js';
import { gitWebhookReceivers } from '../../schemas/deliveries/git-webhook-receivers.schema.js';
import { organizationDeletions } from '../../schemas/deletions/organization-deletions.schema.js';

type Scope = TransactionScope<DatabaseSchema>;
type Row = typeof organizationDeletions.$inferSelect;

/**
 * Reads and writes the deletion state of an organization in its tenant transaction, and exposes
 * the checks the Git transactions make against it. Every method requires the tenant transaction of
 * the organization it names.
 */
export class DrizzleOrganizationDeletionRepository {
  // #region Methods
  /** Reads the state, or the initial state when none is stored. */
  public async find(scope: Scope, organizationId: string): Promise<OrganizationDeletion> {
    assertTenant(scope, organizationId);
    const rows = await scope.db
      .select()
      .from(organizationDeletions)
      .where(eq(organizationDeletions.organizationId, organizationId))
      .limit(1);
    const row = rows[0];
    return row === undefined ? OrganizationDeletion.initial(organizationId) : toDomain(row);
  }

  /**
   * Takes the organization deletion lock exclusively, which task purges take shared, then locks
   * the state row, created at its initial state when missing.
   */
  public async lock(scope: Scope, organizationId: string): Promise<OrganizationDeletion> {
    assertTenant(scope, organizationId);
    await scope.db.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${deletionLockKey(organizationId)}, 0))`,
    );
    await scope.db.insert(organizationDeletions).values({ organizationId }).onConflictDoNothing();
    const rows = await scope.db
      .select()
      .from(organizationDeletions)
      .where(eq(organizationDeletions.organizationId, organizationId))
      .limit(1)
      .for('update');
    const row = rows[0];
    if (row === undefined) throw new Error('The organization deletion state was not recorded.');
    return toDomain(row);
  }

  /** Stores a state returned by a transition of the row locked by `lock`. */
  public async save(scope: Scope, deletion: OrganizationDeletion): Promise<void> {
    const {
      organizationId,
      appliedSequence,
      webhooksStopped,
      stopDeleteAt,
      finalDeletionObserved,
      finalDeletionSequence,
      deletedAt,
      erasedAt,
      erasureAttempts,
      nextErasureAttemptAt,
    } = deletion.snapshot;
    assertTenant(scope, organizationId);
    await scope.db
      .update(organizationDeletions)
      .set({
        appliedSequence,
        webhooksStopped,
        stopDeleteAt,
        stopSequence: stopDeleteAt === null ? null : appliedSequence,
        finalDeletionObserved,
        finalDeletionSequence,
        deletedAt,
        erasedAt,
        erasureAttempts,
        erasureNextAttemptAt: nextErasureAttemptAt,
        updatedAt: sql`now()`,
      })
      .where(eq(organizationDeletions.organizationId, organizationId));
  }

  /**
   * Records on the state row, which `lock` created, the reconciliation generation whose pending
   * deletions export listed the organization.
   */
  public async markListed(scope: Scope, organizationId: string, generation: number): Promise<void> {
    assertTenant(scope, organizationId);
    await scope.db
      .update(organizationDeletions)
      .set({ reconciliationListedGeneration: generation })
      .where(eq(organizationDeletions.organizationId, organizationId));
  }

  /**
   * Locks every receiver of the organization behind the transactions that hold one, and with
   * `retire` disables them for good, the way an operator revocation does.
   */
  public async fenceReceivers(
    scope: Scope,
    organizationId: string,
    retire: boolean,
  ): Promise<void> {
    assertTenant(scope, organizationId);
    if (retire) {
      await scope.db
        .update(gitWebhookReceivers)
        .set({ enabled: false, updatedAt: sql`now()` })
        .where(
          and(
            eq(gitWebhookReceivers.organizationId, organizationId),
            eq(gitWebhookReceivers.enabled, true),
          ),
        );
      return;
    }
    await scope.db
      .select({ id: gitWebhookReceivers.id })
      .from(gitWebhookReceivers)
      .where(eq(gitWebhookReceivers.organizationId, organizationId))
      .for('update');
  }

  /**
   * Whether the inbound webhooks of the organization are stopped, from a scheduling not yet
   * cancelled, a final-deletion fence or a final deletion. The fence counts on its own because the
   * previous version, which ignores it, can still apply a late cancellation. Admission, dispatch,
   * check refresh and merge intent attempts read it after locking their receiver, which an applied
   * scheduling also locks.
   */
  public async webhooksStopped(scope: Scope, organizationId: string): Promise<boolean> {
    assertTenant(scope, organizationId);
    const rows = await scope.db
      .select({
        stopped: sql<boolean>`${organizationDeletions.webhooksStopped} or ${organizationDeletions.finalDeletionObserved}`,
      })
      .from(organizationDeletions)
      .where(eq(organizationDeletions.organizationId, organizationId))
      .limit(1);
    return rows[0]?.stopped === true;
  }

  /**
   * Takes the organization deletion lock shared and tells whether the organization is deleted for
   * good, so a writer that finds no tombstone commits before a final deletion can be recorded.
   */
  public async fenceDeleted(scope: Scope, organizationId: string): Promise<boolean> {
    assertTenant(scope, organizationId);
    await scope.db.execute(
      sql`select pg_advisory_xact_lock_shared(hashtextextended(${deletionLockKey(organizationId)}, 0))`,
    );
    const rows = await scope.db
      .select({ deletedAt: organizationDeletions.deletedAt })
      .from(organizationDeletions)
      .where(eq(organizationDeletions.organizationId, organizationId))
      .limit(1);
    return rows[0]?.deletedAt !== null && rows[0]?.deletedAt !== undefined;
  }
  // #endregion
}

/** The advisory lock of the deletion state of one organization. */
function deletionLockKey(organizationId: string): string {
  return `integration-service:organization-deletion:${organizationId}`;
}

function assertTenant(scope: Scope, organizationId: string): void {
  if (scope.kind !== 'tenant' || scope.organizationId !== organizationId) {
    throw new Error('The organization deletion state does not belong to the tenant transaction.');
  }
}

/**
 * Maps a stored row to the aggregate. `stop_delete_at` counts only while the webhooks are stopped
 * without tombstone by the scheduling that wrote it (`stop_sequence` equal to `applied_sequence`):
 * the version before these columns leaves them behind when it cancels, schedules again or deletes.
 */
function toDomain(row: Row): OrganizationDeletion {
  return OrganizationDeletion.restore({
    organizationId: row.organizationId,
    appliedSequence: row.appliedSequence,
    webhooksStopped: row.webhooksStopped,
    stopDeleteAt:
      row.webhooksStopped && row.deletedAt === null && row.stopSequence === row.appliedSequence
        ? row.stopDeleteAt
        : null,
    finalDeletionObserved: row.finalDeletionObserved,
    finalDeletionSequence: row.finalDeletionSequence,
    deletedAt: row.deletedAt,
    erasedAt: row.erasedAt,
    erasureAttempts: row.erasureAttempts,
    nextErasureAttemptAt: row.erasureNextAttemptAt,
  });
}
