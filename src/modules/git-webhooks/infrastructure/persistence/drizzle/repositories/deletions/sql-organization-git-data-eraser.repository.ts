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

/** pg-boss job states the erasure may remove: every one but `active`, a running job. */
const erasableJobStates = ['created', 'retry', 'completed', 'cancelled', 'failed'].map(
  (state) => sql`${state}`,
);

/** The pg-boss suffix of a queue's dead-letter queue (`@cadenway/nest-jobs`). */
const deadLetterSuffix = '.dead-letter';

/**
 * `OrganizationDataEraser` in SQL over every tenant table of the service, in foreign key order
 * (children before their parents, receivers last). Each batch is one tenant transaction of the
 * organization, where row-level security keeps every statement in it besides its explicit filter.
 *
 * A batch first removes the jobs of the organization waiting, retried, finished or dead-lettered
 * in the queues of the service (not the erasure's own), rechecking their state in the `DELETE`
 * itself so a job activated meanwhile is never removed; then the first table that still holds rows
 * of the organization, up to 500 of them; then its outbox rows the relay will never publish again
 * (`sent`, and `failed`, the events the relay gave up on). A batch that finds nothing anywhere
 * answers `none-left`.
 */
export class SqlOrganizationGitDataEraser implements OrganizationDataEraser {
  // #region Properties
  /**
   * Every table of the service holding rows of an organization that the erasure empties, in the
   * order its foreign keys require. Two are left out: `organization_deletions`, the tombstone kept
   * for good, and `outbox_events`, of which only the rows the relay will never publish again are
   * erased, after this list, while its `pending` and `leased` rows are still published. The
   * organization deletion integration spec checks that this list and these two cover every table
   * with an `organization_id`: a new tenant table must be added here.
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
          const outbox = await eraseSettledOutbox(scope, organizationId);
          if (outbox > 0) return { outcome: 'erased', table: 'outbox_events', rows: outbox };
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
    // The state is checked again by the DELETE, which rereads a row a worker changed meanwhile.
    const result = await scope.db.execute(sql`
      delete from pgboss.job
       where (name, id) in (
         select name, id from pgboss.job
          where name = any(${`{${names.join(',')}}`}::text[])
            and state in (${sql.join(erasableJobStates, sql`, `)})
            and lower(data ->> 'organizationId') = ${organizationId}
          limit ${batchRows})
         and state in (${sql.join(erasableJobStates, sql`, `)})`);
    return result.rowCount ?? 0;
  }
  // #endregion
}

/** Removes up to a batch of the organization's outbox rows the relay will never publish again. */
async function eraseSettledOutbox(
  scope: TransactionScope<DatabaseSchema>,
  organizationId: string,
): Promise<number> {
  const result = await scope.db.execute(sql`
    delete from outbox_events
     where organization_id = ${organizationId}
       and id in (
         select id from outbox_events
          where organization_id = ${organizationId} and status in ('sent', 'failed')
          limit ${batchRows})
       and status in ('sent', 'failed')`);
  return result.rowCount ?? 0;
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
