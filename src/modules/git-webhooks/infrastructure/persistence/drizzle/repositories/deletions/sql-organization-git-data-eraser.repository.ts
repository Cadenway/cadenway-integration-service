import { runWithOrganizationContext } from '@cadenway/nest-common';
import type {
  DatabaseSchema,
  TenantTransactionRunner,
  TransactionScope,
} from '@cadenway/nest-common/database';
import { sql } from 'drizzle-orm';

import type { OrganizationErasureBatch } from '../../../../../application/models/deletions/organization-erasure-batch.model.js';
import type { OrganizationDataEraser } from '../../../../../application/ports/outbound/persistence/deletions/organization-data-eraser.port.js';

/** Rows one batch removes from one table at most. */
const batchRows = 500;

/** The pg-boss suffix of a queue's dead-letter queue (`@cadenway/nest-jobs`). */
const deadLetterSuffix = '.dead-letter';

/**
 * `OrganizationDataEraser` in SQL over every tenant table of the service, in foreign key order
 * (children before their parents, receivers last). Each batch is one tenant transaction of the
 * organization, where row-level security keeps every statement in it besides its explicit filter.
 *
 * A batch first removes the jobs of the organization waiting, retried, finished or dead-lettered
 * in the queues of the service (not the running ones, nor the erasure's own), then takes the first
 * table that still holds rows of the organization and removes up to 500 of them. A batch that finds
 * nothing anywhere answers `none-left`.
 */
export class SqlOrganizationGitDataEraser implements OrganizationDataEraser {
  // #region Properties
  /**
   * Every table of the service holding rows of an organization that the erasure empties, in the
   * order its foreign keys require. Two stay: `organization_deletions`, the tombstone kept for
   * good, and `outbox_events`, whose pending rows the relay still publishes and whose sent rows the
   * kit's retention removes. The organization deletion integration spec checks that this list and
   * these two cover every table with an `organization_id`: a new tenant table must be added here.
   */
  public static readonly order: readonly string[] = [
    'git_merge_intents',
    'git_dispatch_claims',
    'git_webhook_delivery_ids',
    'git_webhook_deliveries',
    'git_links',
    'git_check_observations',
    'git_repository_mappings',
    'git_purged_tasks',
    'git_webhook_receivers',
    'idempotency_keys',
    'event_versions',
  ];
  // #endregion

  // #region Constructor
  /**
   * Binds the tenant runner and the queues whose jobs of the organization it removes, with their
   * dead-letter queues; the caller leaves the erasure queue out.
   */
  public constructor(
    private readonly runner: TenantTransactionRunner<DatabaseSchema>,
    private readonly queues: readonly string[],
  ) {}
  // #endregion

  // #region Methods
  /** Erases one batch. */
  public eraseBatch(organizationId: string): Promise<OrganizationErasureBatch> {
    return runWithOrganizationContext(
      {
        organizationId,
        actor: { type: 'system', id: 'integration-service' },
        role: null,
        scopes: [],
      },
      () =>
        this.runner.run(async (scope): Promise<OrganizationErasureBatch> => {
          if (scope.kind !== 'tenant' || scope.organizationId !== organizationId) {
            throw new Error('The erasure does not belong to the tenant transaction.');
          }
          const jobs = await this.eraseJobs(scope, organizationId);
          if (jobs > 0) return { outcome: 'erased', table: 'jobs', rows: jobs };
          for (const table of SqlOrganizationGitDataEraser.order) {
            const rows = await eraseRows(scope, table, organizationId);
            if (rows > 0) return { outcome: 'erased', table, rows };
          }
          return { outcome: 'none-left' };
        }),
    );
  }

  /** Whether a job of the organization is waiting, retrying or running in a Git queue. */
  public hasLiveJobs(organizationId: string): Promise<boolean> {
    return runWithOrganizationContext(
      {
        organizationId,
        actor: { type: 'system', id: 'integration-service' },
        role: null,
        scopes: [],
      },
      () =>
        this.runner.run(
          async (scope) => {
            const result = await scope.db.execute<{ readonly live: boolean }>(sql`
              select exists (
                select 1 from pgboss.job
                 where name = any(${`{${this.queues.join(',')}}`}::text[])
                   and state in ('created', 'retry', 'active')
                   and lower(data ->> 'organizationId') = ${organizationId}
              ) as live`);
            return result.rows[0]?.live === true;
          },
          { readOnly: true },
        ),
    );
  }

  /** Removes up to a batch of the organization's jobs that are not running. */
  private async eraseJobs(
    scope: TransactionScope<DatabaseSchema>,
    organizationId: string,
  ): Promise<number> {
    const names = this.queues.flatMap((queue) => [queue, `${queue}${deadLetterSuffix}`]);
    const result = await scope.db.execute(sql`
      delete from pgboss.job
       where (name, id) in (
         select name, id from pgboss.job
          where name = any(${`{${names.join(',')}}`}::text[])
            and state <> 'active'
            and lower(data ->> 'organizationId') = ${organizationId}
          limit ${batchRows})`);
    return result.rowCount ?? 0;
  }
  // #endregion
}

/** Removes up to a batch of rows of one table. */
async function eraseRows(
  scope: TransactionScope<DatabaseSchema>,
  table: string,
  organizationId: string,
): Promise<number> {
  const target = sql.identifier(table);
  const result = await scope.db.execute(sql`
    delete from ${target}
     where organization_id = ${organizationId}
       and ctid = any(array(
         select ctid from ${target} where organization_id = ${organizationId} limit ${batchRows}
       ))`);
  return result.rowCount ?? 0;
}
