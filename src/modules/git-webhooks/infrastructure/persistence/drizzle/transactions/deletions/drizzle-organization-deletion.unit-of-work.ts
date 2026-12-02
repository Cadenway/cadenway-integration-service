import { getOrganizationContext, runWithOrganizationContext } from '@cadenway/nest-common';
import type {
  DatabaseSchema,
  SystemTransactionRunner,
  TenantTransactionRunner,
} from '@cadenway/nest-common/database';
import { and, eq, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import type { DeletedOrganizationsRecoveryState } from '../../../../../application/models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../../../application/models/deletions/organization-deletion-store.model.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../../application/ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { OrganizationErasureJobsProducer } from '../../../../jobs/pg-boss/deletions/organization-erasure-jobs.adapter.js';
import type { DrizzleOrganizationDeletionRepository } from '../../repositories/deletions/drizzle-organization-deletion.repository.js';
import { organizationDeletionRecovery } from '../../schemas/deletions/organization-deletion-recovery.schema.js';
import { organizationDeletions } from '../../schemas/deletions/organization-deletions.schema.js';

/**
 * Runs the deletion state in the tenant transaction of its organization, joining the broker
 * receipt transaction of the deduplicator when one is active, and the recovery cursor in system
 * transactions, which touch that one row only.
 */
export class DrizzleOrganizationDeletionUnitOfWork implements OrganizationDeletionUnitOfWork {
  // #region Constructor
  /** Binds the tenant and system runners, the state repository and the erasure job producer. */
  public constructor(
    private readonly tenants: TenantTransactionRunner<DatabaseSchema>,
    private readonly system: SystemTransactionRunner<DatabaseSchema>,
    private readonly deletions: DrizzleOrganizationDeletionRepository,
    private readonly erasures: Pick<OrganizationErasureJobsProducer, 'enqueue' | 'isRunning'>,
  ) {}
  // #endregion

  // #region Methods
  /** Preserves a verified broker context or opens a tenant scope for a job of the service. */
  public inTenant<T>(
    organizationId: string,
    work: (store: OrganizationDeletionStore) => Promise<T>,
  ): Promise<T> {
    const current = getOrganizationContext();
    if (current !== undefined && current.organizationId !== organizationId) {
      throw new Error('The organization deletion does not match the active context.');
    }
    const run = (): Promise<T> =>
      this.tenants.run(async (scope) => {
        if (scope.kind !== 'tenant' || scope.organizationId !== organizationId) {
          throw new Error('The organization deletion does not match the transaction.');
        }
        return work({
          find: () => this.deletions.find(scope, organizationId),
          lock: () => this.deletions.lock(scope, organizationId),
          save: (deletion) => this.deletions.save(scope, deletion),
          fenceReceivers: (retire) => this.deletions.fenceReceivers(scope, organizationId, retire),
          enqueueErasure: (attempt) => this.erasures.enqueue(scope, attempt),
          erasureRunning: () => this.erasures.isRunning(scope),
        });
      });
    if (current !== undefined) return run();
    return runWithOrganizationContext(
      {
        organizationId,
        actor: { type: 'system', id: 'integration-service' },
        role: null,
        scopes: [],
      },
      run,
    );
  }

  /** Lists the due unfinished erasures across organizations, through their partial index. */
  public findUnfinishedErasures(now: Date, limit: number): Promise<readonly string[]> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({ organizationId: organizationDeletions.organizationId })
          .from(organizationDeletions)
          .where(
            and(
              isNotNull(organizationDeletions.deletedAt),
              isNull(organizationDeletions.erasedAt),
              or(
                isNull(organizationDeletions.erasureNextAttemptAt),
                lte(organizationDeletions.erasureNextAttemptAt, now),
              ),
            ),
          )
          .orderBy(
            sql`${organizationDeletions.erasureNextAttemptAt} asc nulls first`,
            organizationDeletions.organizationId,
          )
          .limit(limit);
        return rows.map((row) => row.organizationId);
      },
      { readOnly: true },
    );
  }

  /**
   * Lists the stops of a scheduling without tombstone whose `deleteAt` is at or before `before`,
   * the oldest first, through their partial index. Reads without lock: the recovery locks each one
   * in its tenant transaction and checks it again.
   */
  public findReleasableStops(before: Date, limit: number): Promise<readonly string[]> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({ organizationId: organizationDeletions.organizationId })
          .from(organizationDeletions)
          .where(
            and(
              isNotNull(organizationDeletions.stopDeleteAt),
              lte(organizationDeletions.stopDeleteAt, before),
              eq(organizationDeletions.stopSequence, organizationDeletions.appliedSequence),
              eq(organizationDeletions.webhooksStopped, true),
              isNull(organizationDeletions.deletedAt),
            ),
          )
          .orderBy(organizationDeletions.stopDeleteAt, organizationDeletions.organizationId)
          .limit(limit);
        return rows.map((row) => row.organizationId);
      },
      { readOnly: true },
    );
  }

  /** Reads where the recovery stands, all null before its first run. */
  public readRecoveryState(): Promise<DeletedOrganizationsRecoveryState> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({
            cursor: organizationDeletionRecovery.cursor,
            lastFullScanAt: organizationDeletionRecovery.lastFullScanAt,
            fullScanStartedAt: organizationDeletionRecovery.fullScanStartedAt,
          })
          .from(organizationDeletionRecovery)
          .limit(1);
        return rows[0] ?? { cursor: null, lastFullScanAt: null, fullScanStartedAt: null };
      },
      { readOnly: true },
    );
  }

  /** Stores where the recovery stands in the single row. */
  public saveRecoveryState(state: DeletedOrganizationsRecoveryState): Promise<void> {
    return this.system.run(async (scope) => {
      const values = {
        cursor: state.cursor,
        lastFullScanAt: state.lastFullScanAt,
        fullScanStartedAt: state.fullScanStartedAt,
      };
      await scope.db
        .insert(organizationDeletionRecovery)
        .values({ singleton: true, ...values })
        .onConflictDoUpdate({
          target: organizationDeletionRecovery.singleton,
          set: { ...values, updatedAt: sql`now()` },
        });
    });
  }
  // #endregion
}
