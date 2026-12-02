import { getOrganizationContext, runWithOrganizationContext } from '@cadenway/nest-common';
import type {
  DatabaseSchema,
  SystemTransactionRunner,
  TenantTransactionRunner,
} from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';

import type { OrganizationDeletionStore } from '../../../../../application/models/deletions/organization-deletion-store.model.js';
import type { OrganizationDeletionUnitOfWork } from '../../../../../application/ports/outbound/transactions/deletions/organization-deletion-unit-of-work.port.js';
import type { OrganizationErasureJobsProducer } from '../../../../jobs/pg-boss/deletions/organization-erasure-jobs.adapter.js';
import type { DrizzleOrganizationDeletionRepository } from '../../repositories/deletions/drizzle-organization-deletion.repository.js';
import { organizationDeletionRecovery } from '../../schemas/deletions/organization-deletion-recovery.schema.js';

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
    private readonly erasures: Pick<OrganizationErasureJobsProducer, 'enqueue'>,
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
          enqueueErasure: () => this.erasures.enqueue(scope),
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

  /** Reads the stored cursor. */
  public readRecoveryCursor(): Promise<string | null> {
    return this.system.run(
      async (scope) => {
        const rows = await scope.db
          .select({ cursor: organizationDeletionRecovery.cursor })
          .from(organizationDeletionRecovery)
          .limit(1);
        return rows[0]?.cursor ?? null;
      },
      { readOnly: true },
    );
  }

  /** Stores the cursor in the single row. */
  public saveRecoveryCursor(cursor: string): Promise<void> {
    return this.system.run(async (scope) => {
      await scope.db
        .insert(organizationDeletionRecovery)
        .values({ singleton: true, cursor })
        .onConflictDoUpdate({
          target: organizationDeletionRecovery.singleton,
          set: { cursor, updatedAt: sql`now()` },
        });
    });
  }
  // #endregion
}
