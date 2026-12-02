import { getOrganizationContext, runWithOrganizationContext } from '@cadenway/nest-common';
import type {
  DatabaseSchema,
  SystemTransactionRunner,
  TenantTransactionRunner,
} from '@cadenway/nest-common/database';
import { and, eq, gt, isNotNull, isNull, lte, or, type SQL, sql } from 'drizzle-orm';

import type { DeletedOrganizationsRecoveryState } from '../../../../../application/models/deletions/deleted-organizations-recovery-state.model.js';
import type { OrganizationDeletionStore } from '../../../../../application/models/deletions/organization-deletion-store.model.js';
import type { StopReconciliationProgress } from '../../../../../application/models/deletions/stop-reconciliation-progress.model.js';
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
          markListed: (listing) => this.deletions.markListed(scope, organizationId, listing),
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
   * Lists the stops without tombstone or fence by ascending organization after `after`, through
   * their partial index, leaving out those the walk `listing` listed. Reads without lock: the recovery
   * locks each one in its tenant transaction and checks it again.
   */
  public findStops(
    after: string | null,
    limit: number,
    listing: number,
  ): Promise<readonly string[]> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({ organizationId: organizationDeletions.organizationId })
          .from(organizationDeletions)
          .where(
            and(
              eq(organizationDeletions.webhooksStopped, true),
              isNull(organizationDeletions.deletedAt),
              eq(organizationDeletions.finalDeletionObserved, false),
              sql`${organizationDeletions.reconciliationListing} is distinct from ${listing}`,
              after === null ? undefined : gt(organizationDeletions.organizationId, after),
            ),
          )
          .orderBy(organizationDeletions.organizationId)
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

  /**
   * Stores the end of a full scan and requests a reconciliation in one upsert: with none pending,
   * the next generation starts with a new walk from the first page; with one pending, its progress
   * is kept and the next one is marked due.
   */
  public completeFullScan(state: DeletedOrganizationsRecoveryState): Promise<void> {
    const recovery = organizationDeletionRecovery;
    const pending = sql`${recovery.reconciliationGeneration} > ${recovery.reconciledGeneration}`;
    const keepOr = (kept: SQL, started: SQL): SQL =>
      sql`case when ${pending} then ${kept} else ${started} end`;
    return this.system.run(async (scope) => {
      const values = {
        cursor: state.cursor,
        lastFullScanAt: state.lastFullScanAt,
        fullScanStartedAt: state.fullScanStartedAt,
      };
      await scope.db
        .insert(recovery)
        .values({
          singleton: true,
          ...values,
          reconciliationGeneration: 1,
          reconciliationListing: 1,
        })
        .onConflictDoUpdate({
          target: recovery.singleton,
          set: {
            ...values,
            reconciliationGeneration: keepOr(
              sql`${recovery.reconciliationGeneration}`,
              sql`${recovery.reconciliationGeneration} + 1`,
            ),
            reconciliationListing: keepOr(
              sql`${recovery.reconciliationListing}`,
              sql`${recovery.reconciliationListing} + 1`,
            ),
            reconciliationDue: keepOr(sql`true`, sql`false`),
            reconciliationCursor: keepOr(sql`${recovery.reconciliationCursor}`, sql`null`),
            reconciliationExportComplete: keepOr(
              sql`${recovery.reconciliationExportComplete}`,
              sql`false`,
            ),
            reconciliationStopCursor: keepOr(sql`${recovery.reconciliationStopCursor}`, sql`null`),
            updatedAt: sql`now()`,
          },
        });
    });
  }

  /** Reads the generation started and not completed, with its progress, or null. */
  public readReconciliation(): Promise<StopReconciliationProgress | null> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({
            generation: organizationDeletionRecovery.reconciliationGeneration,
            listing: organizationDeletionRecovery.reconciliationListing,
            cursor: organizationDeletionRecovery.reconciliationCursor,
            exportComplete: organizationDeletionRecovery.reconciliationExportComplete,
            stopCursor: organizationDeletionRecovery.reconciliationStopCursor,
          })
          .from(organizationDeletionRecovery)
          .where(
            gt(
              organizationDeletionRecovery.reconciliationGeneration,
              organizationDeletionRecovery.reconciledGeneration,
            ),
          )
          .limit(1);
        return rows[0] ?? null;
      },
      { readOnly: true },
    );
  }

  /** Replaces the stored progress `previous` with `next` while it is still stored. */
  public saveReconciliation(
    previous: StopReconciliationProgress,
    next: StopReconciliationProgress,
  ): Promise<boolean> {
    return this.system.run(async (scope) => {
      const rows = await scope.db
        .update(organizationDeletionRecovery)
        .set({
          reconciliationListing: next.listing,
          reconciliationCursor: next.cursor,
          reconciliationExportComplete: next.exportComplete,
          reconciliationStopCursor: next.stopCursor,
          updatedAt: sql`now()`,
        })
        .where(storedProgress(previous))
        .returning({ generation: organizationDeletionRecovery.reconciliationGeneration });
      return rows.length > 0;
    });
  }

  /**
   * Records the generation of `progress` completed while its progress is still stored, and starts
   * the generation marked due, if any, with a new walk.
   */
  public completeReconciliation(progress: StopReconciliationProgress): Promise<boolean> {
    const recovery = organizationDeletionRecovery;
    return this.system.run(async (scope) => {
      const rows = await scope.db
        .update(recovery)
        .set({
          reconciledGeneration: progress.generation,
          reconciliationGeneration: sql`case when ${recovery.reconciliationDue} then ${progress.generation + 1}::integer else ${progress.generation}::integer end`,
          reconciliationListing: sql`case when ${recovery.reconciliationDue} then ${recovery.reconciliationListing} + 1 else ${recovery.reconciliationListing} end`,
          reconciliationDue: false,
          reconciliationCursor: null,
          reconciliationExportComplete: false,
          reconciliationStopCursor: null,
          updatedAt: sql`now()`,
        })
        .where(storedProgress(progress))
        .returning({ generation: recovery.reconciledGeneration });
      return rows.length > 0;
    });
  }
  // #endregion
}

/** Matches the recovery row while it still holds `progress` for a pending generation. */
function storedProgress(progress: StopReconciliationProgress): SQL {
  const recovery = organizationDeletionRecovery;
  return sql`${recovery.reconciliationGeneration} = ${progress.generation}
    and ${recovery.reconciledGeneration} < ${progress.generation}
    and ${recovery.reconciliationListing} = ${progress.listing}
    and ${recovery.reconciliationCursor} is not distinct from ${progress.cursor}::text
    and ${recovery.reconciliationExportComplete} = ${progress.exportComplete}
    and ${recovery.reconciliationStopCursor} is not distinct from ${progress.stopCursor}::uuid`;
}
