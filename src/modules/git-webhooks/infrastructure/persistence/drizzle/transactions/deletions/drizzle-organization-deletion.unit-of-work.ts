import { getOrganizationContext, runWithOrganizationContext } from '@cadenway/nest-common';
import type {
  DatabaseSchema,
  SystemTransactionRunner,
  TenantTransactionRunner,
} from '@cadenway/nest-common/database';
import { and, eq, gt, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';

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
          markListed: (generation) => this.deletions.markListed(scope, organizationId, generation),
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
   * their partial index, leaving out those listed in `generation`. Reads without lock: the recovery
   * locks each one in its tenant transaction and checks it again.
   */
  public findStops(
    after: string | null,
    limit: number,
    generation: number,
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
              sql`${organizationDeletions.reconciliationListedGeneration} is distinct from ${generation}`,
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
   * Stores the end of a full scan and requests the next reconciliation generation in one upsert:
   * the generation is incremented and its export starts from its first page.
   */
  public completeFullScan(state: DeletedOrganizationsRecoveryState): Promise<void> {
    return this.system.run(async (scope) => {
      const values = {
        cursor: state.cursor,
        lastFullScanAt: state.lastFullScanAt,
        fullScanStartedAt: state.fullScanStartedAt,
        reconciliationCursor: null,
        reconciliationExportComplete: false,
      };
      await scope.db
        .insert(organizationDeletionRecovery)
        .values({ singleton: true, ...values, reconciliationGeneration: 1 })
        .onConflictDoUpdate({
          target: organizationDeletionRecovery.singleton,
          set: {
            ...values,
            reconciliationGeneration: sql`${organizationDeletionRecovery.reconciliationGeneration} + 1`,
            updatedAt: sql`now()`,
          },
        });
    });
  }

  /** Reads the generation requested and not completed, with its progress, or null. */
  public readReconciliation(): Promise<StopReconciliationProgress | null> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({
            generation: organizationDeletionRecovery.reconciliationGeneration,
            cursor: organizationDeletionRecovery.reconciliationCursor,
            exportComplete: organizationDeletionRecovery.reconciliationExportComplete,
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

  /** Stores the progress only while its generation is the one requested and not completed. */
  public saveReconciliation(progress: StopReconciliationProgress): Promise<boolean> {
    return this.system.run(async (scope) => {
      const rows = await scope.db
        .update(organizationDeletionRecovery)
        .set({
          reconciliationCursor: progress.cursor,
          reconciliationExportComplete: progress.exportComplete,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(organizationDeletionRecovery.reconciliationGeneration, progress.generation),
            lt(organizationDeletionRecovery.reconciledGeneration, progress.generation),
          ),
        )
        .returning({ generation: organizationDeletionRecovery.reconciliationGeneration });
      return rows.length > 0;
    });
  }

  /** Records the generation completed only while it is still the one requested. */
  public completeReconciliation(generation: number): Promise<boolean> {
    return this.system.run(async (scope) => {
      const rows = await scope.db
        .update(organizationDeletionRecovery)
        .set({
          reconciledGeneration: generation,
          reconciliationCursor: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(organizationDeletionRecovery.reconciliationGeneration, generation),
            lt(organizationDeletionRecovery.reconciledGeneration, generation),
          ),
        )
        .returning({ generation: organizationDeletionRecovery.reconciledGeneration });
      return rows.length > 0;
    });
  }
  // #endregion
}
