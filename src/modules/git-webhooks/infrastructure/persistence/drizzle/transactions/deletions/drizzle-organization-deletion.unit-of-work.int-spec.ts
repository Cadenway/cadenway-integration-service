import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { ProblemException, runWithOrganizationContext } from '@cadenway/nest-common';
import { SystemTransactionRunner, TenantTransactionRunner } from '@cadenway/nest-common/database';
import { provisionJobs } from '@cadenway/nest-jobs/provisioning';
import { JobProducer, JobsRuntimeModule } from '@cadenway/nest-jobs/runtime';
import { Test, type TestingModule } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  GIT_DISPATCH_QUEUE,
  GIT_PURGE_QUEUE,
  ORGANIZATION_ERASURE_QUEUE,
} from '../../../../../../../config/job-queues.js';
import type { DeletedOrganizationsSource } from '../../../../../application/ports/outbound/organizations/deletions/deleted-organizations-source.port.js';
import type { OrganizationDeletionStatesSource } from '../../../../../application/ports/outbound/organizations/deletions/organization-deletion-states-source.port.js';
import type { StopReconciliationReporter } from '../../../../../application/ports/outbound/reports/deletions/stop-reconciliation-reporter.port.js';
import { ManageGitWebhookBinding } from '../../../../../application/use-cases/commands/bindings/manage-git-webhook-binding/manage-git-webhook-binding.use-case.js';
import { ApplyOrganizationDeletionEvent } from '../../../../../application/use-cases/commands/deletions/apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { EraseOrganizationGitData } from '../../../../../application/use-cases/commands/deletions/erase-organization-git-data/erase-organization-git-data.use-case.js';
import { RecoverDeletedOrganizations } from '../../../../../application/use-cases/commands/deletions/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { PurgeTaskGitLinks } from '../../../../../application/use-cases/commands/purge/purge-task-git-links/purge-task-git-links.use-case.js';
import type { AuthoritativeDeletionState } from '../../../../../domain/value-objects/deletions/authoritative-deletion-state.value-object.js';
import { OrganizationDeletionStatesAdapter } from '../../../../adapters/organization-service/organization-deletion-states.adapter.js';
import { OrganizationErasureJobsProducer } from '../../../../jobs/pg-boss/deletions/organization-erasure-jobs.adapter.js';
import { GitDispatchJobsProducer } from '../../../../jobs/pg-boss/dispatch/git-dispatch.adapter.js';
import { DrizzleOrganizationDeletionRepository } from '../../repositories/deletions/drizzle-organization-deletion.repository.js';
import { SqlOrganizationGitDataEraser } from '../../repositories/deletions/sql-organization-git-data-eraser.repository.js';
import { DrizzleGitLinkRepository } from '../../repositories/links/drizzle-git-link.repository.js';
import { DrizzleGitWebhookBindingUnitOfWork } from '../bindings/drizzle-git-webhook-binding.unit-of-work.js';
import { DrizzleGitAdmissionUnitOfWork } from '../deliveries/drizzle-git-admission.unit-of-work.js';
import { DrizzleGitPurgeUnitOfWork } from '../purge/drizzle-git-purge.unit-of-work.js';
import { DrizzleOrganizationDeletionUnitOfWork } from './drizzle-organization-deletion.unit-of-work.js';

const project = `cadenway-integration-org-deletion-test-${String(process.pid)}`;
const atelierNord = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b2f';
const studioPivot = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c50';
/** A scheduling Integration missed, listed by the pending deletions export. */
const missedScheduling = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c70';
/** A stop whose cancellation was missed: the lookup answers `active`. */
const missedCancellation = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c80';
/** A stop of an older deletion: the lookup answers a newer `pending-deletion`. */
const rescheduled = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c90';
/** A stop whose final deletion committed: the lookup answers `deleted`. */
const finallyDeleted = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3ca0';
/** A stop the lookup lists as `unknown`. */
const unknownStop = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3cb0';
/** A stop recorded by the previous version, without its deleteAt. */
const legacyStop = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3cc0';
/** A stop reconciled while organization-service is unavailable. */
const unreachable = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3cd0';
const deleteAt = new Date('2027-01-31T10:00:00Z');
const newerDeleteAt = new Date('2027-02-28T10:00:00Z');
const atelierReceiver = '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e02';
const pivotReceiver = '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e12';
const taskId = '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e03';
const spaceId = '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e05';
const camilleMartin = '019a5f3c-8d2e-7c4a-9b1f-3e5d7a9c1b30';
const integrationId = '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e06';
const queues = [GIT_DISPATCH_QUEUE, GIT_PURGE_QUEUE, ORGANIZATION_ERASURE_QUEUE];

function compose(...args: readonly string[]): string {
  return execFileSync(
    'docker',
    ['compose', '--project-name', project, '--file', resolve('compose.dev.yaml'), ...args],
    {
      encoding: 'utf8',
      env: { ...process.env, DEV_POSTGRES_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

/** The reads of the reconciliation, an empty pending export and no lookup answer by default. */
function reads(
  page: OrganizationDeletionStatesSource['page'] = () =>
    Promise.resolve({ items: [], nextCursor: null }),
  lookup: OrganizationDeletionStatesSource['lookup'] = () =>
    Promise.resolve({ items: [], unknown: [] }),
) {
  return { page: vi.fn(page), lookup: vi.fn(lookup) };
}

/** A reporter that records what the reconciliation reports. */
function reporter() {
  return {
    released: vi.fn<StopReconciliationReporter['released']>(),
    unknown: vi.fn<StopReconciliationReporter['unknown']>(),
    unavailable: vi.fn<StopReconciliationReporter['unavailable']>(),
  };
}

function inOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
  return runWithOrganizationContext(
    {
      organizationId,
      actor: { type: 'system', id: 'integration-service' },
      role: null,
      scopes: [],
    },
    work,
  );
}

describe('Organization deletion of Git data', () => {
  let pool: pg.Pool | undefined;
  let runtime: TestingModule | undefined;
  let tenants: TenantTransactionRunner;
  let producer: JobProducer;
  let work: DrizzleOrganizationDeletionUnitOfWork;
  let apply: ApplyOrganizationDeletionEvent;
  let eraser: SqlOrganizationGitDataEraser;
  let migrationUrl: string;

  /** Runs one query in the tenant transaction of the organization. */
  const query = async (
    organizationId: string,
    text: string,
    values: readonly unknown[] = [],
  ): Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }> => {
    const result = await inOrganization(organizationId, () =>
      tenants.run(({ client }) => client.query(text, [...values])),
    );
    return { rows: result.rows as Readonly<Record<string, unknown>>[] };
  };

  const event = (
    kind: 'scheduled' | 'cancelled' | 'deleted',
    organizationId: string,
    deletionSequence: number,
  ) =>
    apply.execute({
      kind,
      organizationId,
      deletionSequence,
      occurredAt: new Date('2027-01-01T10:00:00Z'),
      deleteAt: kind === 'scheduled' ? new Date('2027-01-31T10:00:00Z') : null,
    });

  const admission = (organizationId: string, bindingId: string) =>
    new DrizzleGitAdmissionUnitOfWork(
      tenants,
      [
        {
          bindingId,
          organizationId,
          provider: 'github',
          revision: 1,
          signingSecret: 'x'.repeat(32),
        },
      ],
      new GitDispatchJobsProducer(producer),
    ).run(
      { bindingId, organizationId, provider: 'github', revision: 1, signingSecret: 'x'.repeat(32) },
      () => Promise.resolve('ran'),
    );

  /** Seeds every Git table of the organization, with 1001 links. */
  const seed = async (organizationId: string, receiverId: string): Promise<void> => {
    await inOrganization(organizationId, () =>
      tenants.run(async (scope) => {
        const { client } = scope;
        await client.query(
          "insert into git_webhook_receivers (organization_id, id, provider) values ($1, $2, 'github')",
          [organizationId, receiverId],
        );
        await client.query(
          `insert into git_repository_mappings (organization_id, receiver_id, integration_id,
             provider, repository_id, installation_id, space_id, mapping_author_user_id)
           values ($1, $2, $3, 'github', 1, 1, $4, $5)`,
          [organizationId, receiverId, integrationId, spaceId, camilleMartin],
        );
        const delivery = await client.query(
          `insert into git_webhook_deliveries (organization_id, receiver_id, provider, receiver_revision, digest)
           values ($1, $2, 'github', 1, $3) returning id`,
          [organizationId, receiverId, 'a'.repeat(64)],
        );
        const deliveryId = (delivery.rows[0] as { readonly id: string } | undefined)?.id;
        await client.query(
          `insert into git_webhook_delivery_ids (organization_id, receiver_id, provider, delivery_id, receipt_id)
           values ($1, $2, 'github', 'delivery-1', $3)`,
          [organizationId, receiverId, deliveryId],
        );
        await client.query(
          `insert into git_dispatch_claims (organization_id, delivery_id, task_key) values ($1, $2, 'CAD-482')`,
          [organizationId, deliveryId],
        );
        await client.query(
          `insert into git_links (organization_id, receiver_id, provider, task_id, task_key,
             identity_hash, identity, status, version)
           select $1, $2, 'github', $3, 'CAD-482', lpad(to_hex(link), 64, '0'), '{}', 'created', 1
             from generate_series(1, 1001) as links(link)`,
          [organizationId, receiverId, taskId],
        );
        await client.query(
          `insert into git_merge_intents (organization_id, link_id, delivery_id, command_key,
             task_key, mapping, target_status)
           select organization_id, id, $2, 'command-1', 'CAD-482', '{}', 'done'
             from git_links where organization_id = $1 limit 1`,
          [organizationId, deliveryId],
        );
        await client.query(
          `insert into git_check_observations (organization_id, receiver_id, provider,
             repository_id, head_sha, attempt_id, status, conclusion, observed_at_ms)
           values ($1, $2, 'github', 1, $3, 1, 'completed', 'success', 1)`,
          [organizationId, receiverId, 'b'.repeat(40)],
        );
        await client.query(
          "insert into git_purged_tasks (organization_id, task_key) values ($1, 'CAD-483')",
          [organizationId],
        );
        await client.query(
          `insert into outbox_events (id, event_name, subject, stream, organization_id, payload, status, sent_at)
           select uuidv7(), 'git.pr-opened.v1', 'evt.git.pr-opened.v1', 'EVENTS', $1, '{}', status,
                  case when status = 'sent' then now() end
             from unnest(array['pending', 'sent', 'failed']) as statuses(status)`,
          [organizationId],
        );
        await producer.enqueue(
          scope,
          GIT_PURGE_QUEUE.name,
          { taskKey: 'CAD-484' },
          {
            occurrenceKey: `seed:${organizationId}`,
          },
        );
      }),
    );
  };

  /** Runs the rollback check of docs/development.md as the migrator role. */
  const rollbackBlockers = async (): Promise<number> => {
    const migrator = new pg.Pool({ connectionString: migrationUrl, max: 1 });
    try {
      const client = await migrator.connect();
      try {
        await client.query('begin read only');
        await client.query("set local app.system_access = 'on'");
        const result = await client.query<{ blocking: number }>(
          `select
             (select count(*) from organization_deletions
               where erased_at is null and (deleted_at is not null or webhooks_stopped))
           + (select count(*) from pgboss.job
               where name = 'integration.erase-organization'
                 and state in ('created', 'retry', 'active'))
           as blocking`,
        );
        await client.query('commit');
        return Number(result.rows[0]?.blocking);
      } finally {
        client.release();
      }
    } finally {
      await migrator.end();
    }
  };

  /** Counts the rows of every erased table and the queued jobs of the organization. */
  const counts = async (organizationId: string): Promise<Record<string, number>> => {
    const tables = [...SqlOrganizationGitDataEraser.order];
    const result = await query(
      organizationId,
      `select ${tables
        .map(
          (table) => `(select count(*)::int from ${table} where organization_id = $1) as ${table}`,
        )
        .join(', ')},
        (select count(*)::int from pgboss.job
          where lower(data ->> 'organizationId') = $1::text and name <> $2) as jobs`,
      [organizationId, ORGANIZATION_ERASURE_QUEUE.name],
    );
    return (result.rows[0] ?? {}) as Record<string, number>;
  };

  beforeAll(async () => {
    compose('up', '--detach', '--wait', '--wait-timeout', '120', 'postgres');
    const port = compose('port', 'postgres', '5432').trim().split(':').at(-1);
    if (port === undefined) throw new Error('PostgreSQL port is unavailable.');
    migrationUrl = `postgres://integration_migrator:integration_migrator@127.0.0.1:${port}/integration`;
    const migrator = new pg.Pool({ connectionString: migrationUrl });
    try {
      await migrate(drizzle({ client: migrator }), { migrationsFolder: resolve('migrations') });
      await provisionJobs({
        connection: { connectionString: migrationUrl },
        appRole: 'integration_app',
        queues,
      });
    } finally {
      await migrator.end();
    }
    const connectionString = `postgres://integration_app:integration_app@127.0.0.1:${port}/integration`;
    pool = new pg.Pool({ connectionString });
    tenants = new TenantTransactionRunner(pool);
    runtime = await Test.createTestingModule({
      imports: [
        JobsRuntimeModule.forRoot({
          connection: { connectionString },
          queues,
          capabilities: ['producer'],
          poolSize: 2,
        }),
      ],
    }).compile();
    await runtime.init();
    producer = runtime.get(JobProducer);
    work = new DrizzleOrganizationDeletionUnitOfWork(
      tenants,
      new SystemTransactionRunner(pool),
      new DrizzleOrganizationDeletionRepository(),
      new OrganizationErasureJobsProducer(producer),
    );
    apply = new ApplyOrganizationDeletionEvent(work);
    eraser = new SqlOrganizationGitDataEraser(tenants, [
      GIT_DISPATCH_QUEUE.name,
      GIT_PURGE_QUEUE.name,
    ]);
    await seed(atelierNord, atelierReceiver);
    await seed(studioPivot, pivotReceiver);
  });

  afterAll(async () => {
    try {
      await runtime?.close();
      await pool?.end();
    } finally {
      compose('down', '--volumes', '--remove-orphans');
    }
  });

  it('acknowledges deliveries without work from a newer scheduling until a newer cancellation', async () => {
    expect(await admission(atelierNord, atelierReceiver)).toEqual({ active: true, result: 'ran' });

    // The cancellation of the deletion arrives before its own scheduling.
    expect(await event('cancelled', atelierNord, 2)).toEqual({
      outcome: 'applied',
      erasureEnqueued: false,
    });
    expect(await event('scheduled', atelierNord, 1)).toMatchObject({ outcome: 'stale' });
    expect(await admission(atelierNord, atelierReceiver)).toEqual({ active: true, result: 'ran' });

    expect(await event('scheduled', atelierNord, 3)).toMatchObject({ outcome: 'applied' });
    expect(await admission(atelierNord, atelierReceiver)).toEqual({ active: false, stopped: true });
    // Another organization keeps working.
    expect(await admission(studioPivot, pivotReceiver)).toEqual({ active: true, result: 'ran' });

    expect(await event('cancelled', atelierNord, 4)).toMatchObject({ outcome: 'applied' });
    expect(await admission(atelierNord, atelierReceiver)).toEqual({ active: true, result: 'ran' });
  });

  it('records the final deletion over a newer state, retires the receivers and queues one erasure', async () => {
    expect(await event('scheduled', atelierNord, 5)).toMatchObject({ outcome: 'applied' });
    expect(await event('deleted', atelierNord, 3)).toEqual({
      outcome: 'applied',
      erasureEnqueued: true,
    });
    expect(await event('deleted', atelierNord, 6)).toEqual({
      outcome: 'dropped',
      erasureEnqueued: false,
    });
    expect(await event('cancelled', atelierNord, 9)).toMatchObject({ outcome: 'dropped' });

    const state = await query(
      atelierNord,
      'select applied_sequence, webhooks_stopped, deleted_at is not null as deleted from organization_deletions',
    );
    expect(state.rows).toEqual([{ applied_sequence: 5, webhooks_stopped: true, deleted: true }]);
    const receivers = await query(atelierNord, 'select enabled from git_webhook_receivers');
    expect(receivers.rows).toEqual([{ enabled: false }]);
    const jobs = await query(
      atelierNord,
      'select count(*)::int as count from pgboss.job where name = $1',
      [ORGANIZATION_ERASURE_QUEUE.name],
    );
    expect(jobs.rows).toEqual([{ count: 1 }]);
    // A delivery signed for a retired receiver is refused.
    expect(await admission(atelierNord, atelierReceiver)).toEqual({ active: false });
  });

  it('drops a late task purge and a registration of the deleted organization', async () => {
    const purge = new PurgeTaskGitLinks(
      new DrizzleGitPurgeUnitOfWork(tenants, new DrizzleGitLinkRepository(), producer),
    );
    await purge.execute({
      organizationId: atelierNord,
      eventId: '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e41',
      taskKey: 'CAD-490',
      batch: 0,
      signal: new AbortController().signal,
    });
    const markers = await query(
      atelierNord,
      "select count(*)::int as count from git_purged_tasks where task_key = 'CAD-490'",
    );
    expect(markers.rows).toEqual([{ count: 0 }]);

    const registered = await new ManageGitWebhookBinding(
      new DrizzleGitWebhookBindingUnitOfWork(tenants),
    ).execute({
      action: 'register',
      organizationId: atelierNord,
      bindingId: '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e42',
      provider: 'gitlab',
      revision: 1,
      repositoryId: 2,
      installationId: null,
      integrationId,
      spaceId,
      mappingAuthorUserId: camilleMartin,
    });
    expect(registered).toBe(false);
  });

  it('erases every Git row and job of the deleted organization in resumable batches only', async () => {
    const erasedAt = new Date('2027-01-01T10:05:00Z');
    const report = vi.fn<(organizationId: string) => void>();
    const erase = new EraseOrganizationGitData(work, eraser, { report }, () => erasedAt);
    const before = await counts(atelierNord);
    expect(before).toMatchObject({ git_links: 1001, git_webhook_receivers: 1, jobs: 1 });

    // An attempt that expires after its first batches leaves the rest for the retry.
    const controller = new AbortController();
    const spy = vi.spyOn(eraser, 'eraseBatch');
    spy.mockImplementationOnce(async (organizationId) => {
      const batch = await SqlOrganizationGitDataEraser.prototype.eraseBatch.call(
        eraser,
        organizationId,
      );
      controller.abort(new Error('expired attempt'));
      return batch;
    });
    await expect(
      erase.execute({ organizationId: atelierNord, signal: controller.signal }),
    ).rejects.toThrow('expired attempt');
    spy.mockRestore();
    expect(await counts(atelierNord)).toMatchObject({ jobs: 0, git_links: 1001 });

    // A Git job of the organization still running keeps the erasure from recording its end.
    const running = await inOrganization(atelierNord, () =>
      tenants.run((scope) =>
        producer.enqueue(
          scope,
          GIT_DISPATCH_QUEUE.name,
          { taskKey: 'CAD-482' },
          {
            occurrenceKey: 'running',
          },
        ),
      ),
    );
    await query(atelierNord, "update pgboss.job set state = 'active' where id = $1", [
      running.jobId,
    ]);
    await expect(
      erase.execute({ organizationId: atelierNord, signal: new AbortController().signal }),
    ).resolves.toMatchObject({ outcome: 'waiting' });
    expect(await counts(atelierNord)).toMatchObject({ git_links: 0, jobs: 1 });
    const waiting = await query(atelierNord, 'select erased_at from organization_deletions');
    expect(waiting.rows).toEqual([{ erased_at: null }]);
    expect(report).not.toHaveBeenCalled();
    // What the job wrote before it finished is erased with the end.
    await query(
      atelierNord,
      "insert into git_purged_tasks (organization_id, task_key) values ($1, 'CAD-499')",
      [atelierNord],
    );
    await query(atelierNord, "update pgboss.job set state = 'completed' where id = $1", [
      running.jobId,
    ]);

    expect(await rollbackBlockers()).toBeGreaterThan(0);

    const output = await erase.execute({
      organizationId: atelierNord,
      signal: new AbortController().signal,
    });
    expect(output).toMatchObject({ outcome: 'erased' });
    // The relay still publishes the pending event; what it will never publish again is erased.
    const outbox = await query(
      atelierNord,
      'select status from outbox_events where organization_id = $1',
      [atelierNord],
    );
    expect(outbox.rows).toEqual([{ status: 'pending' }]);
    // The rollback check counts the erasure job until it is no longer live.
    expect(await rollbackBlockers()).toBe(1);
    await query(atelierNord, "update pgboss.job set state = 'completed' where name = $1", [
      ORGANIZATION_ERASURE_QUEUE.name,
    ]);
    expect(await rollbackBlockers()).toBe(0);
    expect(Object.values(await counts(atelierNord)).every((count) => count === 0)).toBe(true);
    const state = await query(atelierNord, 'select erased_at from organization_deletions');
    expect(state.rows).toEqual([{ erased_at: erasedAt }]);
    expect(report).toHaveBeenCalledExactlyOnceWith(atelierNord);

    // A second run finds nothing left; the other organization keeps all of its data.
    await expect(
      erase.execute({ organizationId: atelierNord, signal: new AbortController().signal }),
    ).resolves.toEqual({ outcome: 'erased', batches: 0, rows: 0 });
    expect(report).toHaveBeenCalledTimes(1);
    expect(await counts(studioPivot)).toMatchObject({
      git_links: 1001,
      git_merge_intents: 1,
      git_webhook_receivers: 1,
      jobs: 1,
    });
  });

  it('erases nothing for an organization without tombstone', async () => {
    const erase = new EraseOrganizationGitData(work, eraser, { report: vi.fn() }, () => new Date());

    await expect(
      erase.execute({ organizationId: studioPivot, signal: new AbortController().signal }),
    ).resolves.toEqual({ outcome: 'not-deleted' });
    expect(await counts(studioPivot)).toMatchObject({ git_links: 1001 });
  });

  it('covers every table that holds an organization, the tombstone and the outbox aside', async () => {
    const result = await query(
      studioPivot,
      `select table_name from information_schema.columns
        where table_schema = 'public' and column_name = 'organization_id'
        order by table_name`,
    );
    expect(result.rows.map((row) => row.table_name)).toEqual(
      [...SqlOrganizationGitDataEraser.order, 'organization_deletions', 'outbox_events'].sort(),
    );
  });

  it('recovers a missed deletion from the export and stores the cursor of the next page', async () => {
    const page = vi.fn<DeletedOrganizationsSource['page']>();
    page
      .mockResolvedValueOnce({
        items: [{ organizationId: studioPivot, deletedAt: new Date('2026-11-20T03:00:00Z') }],
        nextCursor: 'cursor-1',
      })
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockResolvedValue({ items: [], nextCursor: null });
    const clock = { now: new Date('2027-01-02T12:00:00Z') };
    const recover = new RecoverDeletedOrganizations(
      work,
      { page },
      reads(),
      () => clock.now,
      reporter(),
    );

    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      resumed: 0,
      pages: 2,
      recorded: 1,
      reconciliation: 'complete',
      scheduled: 0,
      released: [],
      rescheduled: 0,
      fenced: 0,
    });
    // Its first erasure job is still queued: the erasure is checked again later.
    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      resumed: 0,
      pages: 1,
      recorded: 0,
      reconciliation: 'not-run',
      scheduled: 0,
      released: [],
      rescheduled: 0,
      fenced: 0,
    });
    expect(page.mock.calls).toEqual([[null], ['cursor-1'], ['cursor-1']]);
    const state = await query(
      studioPivot,
      'select webhooks_stopped, deleted_at from organization_deletions',
    );
    expect(state.rows).toEqual([
      { webhooks_stopped: true, deleted_at: new Date('2026-11-20T03:00:00Z') },
    ]);
    const receivers = await query(studioPivot, 'select enabled from git_webhook_receivers');
    expect(receivers.rows).toEqual([{ enabled: false }]);
    const jobs = await query(
      studioPivot,
      'select count(*)::int as count from pgboss.job where name = $1 and lower(data ->> $2) = $3',
      [ORGANIZATION_ERASURE_QUEUE.name, 'organizationId', studioPivot],
    );
    expect(jobs.rows).toEqual([{ count: 1 }]);
    const recovery = await query(
      studioPivot,
      'select cursor, last_full_scan_at, full_scan_started_at from organization_deletion_recovery',
    );
    expect(recovery.rows).toEqual([
      { cursor: 'cursor-1', last_full_scan_at: clock.now, full_scan_started_at: null },
    ]);

    // The queue gave up on the first job: the next run queues a new attempt, whatever the export.
    await query(studioPivot, "update pgboss.job set state = 'failed' where name = $1", [
      ORGANIZATION_ERASURE_QUEUE.name,
    ]);
    clock.now = new Date('2027-01-02T12:10:00Z');
    await expect(recover.execute(new AbortController().signal)).resolves.toMatchObject({
      resumed: 1,
    });
    const attempts = await query(
      studioPivot,
      'select erasure_attempts, erasure_next_attempt_at from organization_deletions',
    );
    expect(attempts.rows).toEqual([
      { erasure_attempts: 1, erasure_next_attempt_at: new Date('2027-01-02T12:20:00Z') },
    ]);
    const queued = await query(
      studioPivot,
      `select state, count(*)::int as count from pgboss.job
        where name = $1 and lower(data ->> 'organizationId') = $2::text
        group by state order by state`,
      [ORGANIZATION_ERASURE_QUEUE.name, studioPivot],
    );
    expect(queued.rows).toEqual([
      { state: 'created', count: 1 },
      { state: 'failed', count: 1 },
    ]);
    // Not due yet: nothing more is queued, and a page listing the tombstone again keeps its backoff.
    page.mockResolvedValueOnce({
      items: [{ organizationId: studioPivot, deletedAt: new Date('2026-11-20T03:00:00Z') }],
      nextCursor: null,
    });
    clock.now = new Date('2027-01-02T12:15:00Z');
    await expect(recover.execute(new AbortController().signal)).resolves.toMatchObject({
      resumed: 0,
      recorded: 0,
    });
    const kept = await query(
      studioPivot,
      'select erasure_attempts, erasure_next_attempt_at from organization_deletions',
    );
    expect(kept.rows).toEqual(attempts.rows);
    const stillQueued = await query(
      studioPivot,
      `select count(*)::int as count from pgboss.job
        where name = $1 and lower(data ->> 'organizationId') = $2::text`,
      [ORGANIZATION_ERASURE_QUEUE.name, studioPivot],
    );
    expect(stillQueued.rows).toEqual([{ count: 2 }]);
  });

  /** Starts a recovery whose next run is a full scan that finds no tombstone. */
  const fullScan = async (
    states: OrganizationDeletionStatesSource,
    reports: StopReconciliationReporter,
  ) => {
    await work.saveRecoveryState({ cursor: null, lastFullScanAt: null, fullScanStartedAt: null });
    const page = vi
      .fn<DeletedOrganizationsSource['page']>()
      .mockResolvedValue({ items: [], nextCursor: null });
    return new RecoverDeletedOrganizations(
      work,
      { page },
      states,
      () => new Date('2027-01-10T12:00:00Z'),
      reports,
    ).execute(new AbortController().signal);
  };

  /** Runs the recovery ten minutes after the last full scan, which starts none. */
  const nextRun = (
    states: OrganizationDeletionStatesSource,
    reports: StopReconciliationReporter,
  ) => {
    const page = vi
      .fn<DeletedOrganizationsSource['page']>()
      .mockResolvedValue({ items: [], nextCursor: null });
    return new RecoverDeletedOrganizations(
      work,
      { page },
      states,
      () => new Date('2027-01-10T12:10:00Z'),
      reports,
    ).execute(new AbortController().signal);
  };

  /** Reads the reconciliation columns of the recovery row. */
  const reconciliation = async () =>
    (
      await query(
        atelierNord,
        `select reconciliation_generation > reconciled_generation as pending,
                reconciliation_generation, reconciliation_listing, reconciliation_due,
                reconciliation_cursor, reconciliation_export_complete, reconciliation_stop_cursor
           from organization_deletion_recovery`,
      )
    ).rows[0];

  /** Registers a receiver of the organization, without other Git data. */
  const receiver = (organizationId: string, receiverId: string) =>
    query(
      organizationId,
      "insert into git_webhook_receivers (organization_id, id, provider) values ($1, $2, 'github')",
      [organizationId, receiverId],
    );

  /** Reads the stored deletion state of the organization. */
  const stored = async (organizationId: string) =>
    (
      await query(
        organizationId,
        `select applied_sequence, webhooks_stopped, stop_delete_at, stop_sequence,
                final_deletion_observed, final_deletion_sequence, deleted_at is not null as deleted
           from organization_deletions`,
      )
    ).rows[0];

  const schedule = (organizationId: string, deletionSequence: number) =>
    apply.execute({
      kind: 'scheduled',
      organizationId,
      deletionSequence,
      occurredAt: new Date('2026-12-04T12:00:00Z'),
      deleteAt,
    });

  it('reconciles the stops at the end of a full scan: the pending export first, then each lookup answer', async () => {
    for (const organizationId of [
      missedCancellation,
      rescheduled,
      finallyDeleted,
      unknownStop,
      legacyStop,
    ]) {
      await schedule(organizationId, 1);
    }
    // The previous version writes neither stop_delete_at nor stop_sequence.
    await query(
      legacyStop,
      'update organization_deletions set stop_delete_at = null, stop_sequence = null',
    );
    await receiver(missedScheduling, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e70');
    await receiver(missedCancellation, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e80');
    const answers = new Map<string, AuthoritativeDeletionState>([
      [missedCancellation, { status: 'active', sequence: 2 }],
      [legacyStop, { status: 'active', sequence: 2 }],
      [rescheduled, { status: 'pending-deletion', sequence: 3, deleteAt: newerDeleteAt }],
      [finallyDeleted, { status: 'deleted', sequence: 4 }],
    ]);
    const states = reads(
      (cursor) =>
        Promise.resolve(
          cursor === null
            ? {
                items: [{ organizationId: missedScheduling, deletionSequence: 2, deleteAt }],
                nextCursor: 'pending-1',
              }
            : { items: [], nextCursor: null },
        ),
      (organizationIds) =>
        Promise.resolve({
          items: organizationIds.flatMap((organizationId) => {
            const state = answers.get(organizationId);
            return state === undefined ? [] : [{ organizationId, state }];
          }),
          unknown: organizationIds.filter((organizationId) => organizationId === unknownStop),
        }),
    );
    const reports = reporter();

    await expect(fullScan(states, reports)).resolves.toMatchObject({
      reconciliation: 'complete',
      scheduled: 1,
      released: [missedCancellation, legacyStop],
      rescheduled: 1,
      fenced: 1,
    });
    expect(states.page.mock.calls).toEqual([[null], ['pending-1']]);
    // Only the stops the pending export did not list, without tombstone, are looked up.
    expect(states.lookup.mock.calls).toEqual([
      [[missedCancellation, rescheduled, finallyDeleted, unknownStop, legacyStop]],
    ]);
    expect(reports.released.mock.calls).toEqual([[missedCancellation], [legacyStop]]);
    expect(reports.unknown).toHaveBeenCalledExactlyOnceWith(unknownStop);

    // Step 1: the missed scheduling stops the webhooks with its deleteAt and sequence.
    expect(await stored(missedScheduling)).toMatchObject({
      applied_sequence: 2,
      webhooks_stopped: true,
      stop_delete_at: deleteAt,
      stop_sequence: 2,
    });
    expect(await admission(missedScheduling, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e70')).toEqual({
      active: false,
      stopped: true,
    });
    // A late cancellation of an older deletion is stale.
    await expect(event('cancelled', missedScheduling, 1)).resolves.toMatchObject({
      outcome: 'stale',
    });
    // Step 2: `active` releases the stop and records its sequence as the cancellation.
    for (const organizationId of [missedCancellation, legacyStop]) {
      expect(await stored(organizationId)).toMatchObject({
        applied_sequence: 2,
        webhooks_stopped: false,
        stop_delete_at: null,
        stop_sequence: null,
      });
    }
    expect(await admission(missedCancellation, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9e80')).toEqual({
      active: true,
      result: 'ran',
    });
    await expect(event('cancelled', missedCancellation, 2)).resolves.toMatchObject({
      outcome: 'stale',
    });
    // A newer `pending-deletion` is applied as its scheduling.
    expect(await stored(rescheduled)).toMatchObject({
      applied_sequence: 3,
      webhooks_stopped: true,
      stop_delete_at: newerDeleteAt,
      stop_sequence: 3,
    });
    // `deleted` keeps the stop and records the fence, without tombstone.
    expect(await stored(finallyDeleted)).toMatchObject({
      applied_sequence: 1,
      webhooks_stopped: true,
      final_deletion_observed: true,
      final_deletion_sequence: 4,
      deleted: false,
    });
    // `unknown` keeps the stop and records nothing.
    expect(await stored(unknownStop)).toMatchObject({
      applied_sequence: 1,
      webhooks_stopped: true,
      stop_delete_at: deleteAt,
      final_deletion_observed: false,
    });
  });

  it('drops a late scheduling or cancellation after the fence, even once the previous version unstopped it', async () => {
    await receiver(finallyDeleted, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9ea0');
    await expect(event('cancelled', finallyDeleted, 9)).resolves.toEqual({
      outcome: 'dropped',
      erasureEnqueued: false,
    });
    await expect(event('scheduled', finallyDeleted, 10)).resolves.toMatchObject({
      outcome: 'dropped',
    });
    expect(await stored(finallyDeleted)).toMatchObject({
      applied_sequence: 1,
      webhooks_stopped: true,
    });
    // The previous version ignores the fence and can still apply a cancellation.
    await query(finallyDeleted, 'update organization_deletions set webhooks_stopped = false');
    expect(await admission(finallyDeleted, '019a700b-1a2b-7c3d-8e4f-5a6b7c8d9ea0')).toEqual({
      active: false,
      stopped: true,
    });
    // A fenced organization is not looked up again.
    const states = reads();
    await fullScan(states, reporter());
    expect(states.lookup.mock.calls.flat(2)).not.toContain(finallyDeleted);
  });

  it('still applies a late organization.deleted.v1 after the fence, with its final side effects', async () => {
    await expect(event('deleted', finallyDeleted, 4)).resolves.toEqual({
      outcome: 'applied',
      erasureEnqueued: true,
    });

    expect(await stored(finallyDeleted)).toMatchObject({
      applied_sequence: 4,
      webhooks_stopped: true,
      final_deletion_observed: true,
      deleted: true,
    });
    const receivers = await query(finallyDeleted, 'select enabled from git_webhook_receivers');
    expect(receivers.rows).toEqual([{ enabled: false }]);
    const jobs = await query(
      finallyDeleted,
      'select count(*)::int as count from pgboss.job where name = $1 and lower(data ->> $2) = $3',
      [ORGANIZATION_ERASURE_QUEUE.name, 'organizationId', finallyDeleted],
    );
    expect(jobs.rows).toEqual([{ count: 1 }]);
  });

  it.each([
    ['unavailable', 503, 'organization.unavailable'],
    ['not served yet', 404, 'request.not-found'],
  ] as const)(
    'keeps every stop and retries the pending reconciliation at the next run when organization-service is %s',
    async (_, status, code) => {
      await schedule(unreachable, 1);
      const before = await stored(unreachable);
      for (const failing of ['pending-deletions', 'deletion-states'] as const) {
        const fetch = vi.fn((path: string) =>
          failing === 'deletion-states' && path.startsWith('/internal/v1/pending-')
            ? Promise.resolve(
                new Response(JSON.stringify({ items: [], nextCursor: null }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              )
            : Promise.reject(new ProblemException({ status, code })),
        );
        const reports = reporter();

        await expect(
          fullScan(new OrganizationDeletionStatesAdapter({ fetch }), reports),
        ).resolves.toMatchObject({ reconciliation: 'failed', released: [], fenced: 0 });
        expect(reports.unavailable).toHaveBeenCalledExactlyOnceWith(failing);
        expect(fetch.mock.calls.some(([path]) => path.endsWith('/lookup'))).toBe(
          failing === 'deletion-states',
        );
        expect(await stored(unreachable)).toEqual(before);
        expect(await stored(unknownStop)).toMatchObject({ webhooks_stopped: true });
        expect(await reconciliation()).toMatchObject({
          pending: true,
          reconciliation_export_complete: failing === 'deletion-states',
        });

        // The next run, without a new full scan, retries and completes the same generation.
        const retry = reads();
        await expect(nextRun(retry, reporter())).resolves.toMatchObject({
          pages: 1,
          recorded: 0,
          reconciliation: 'complete',
        });
        expect(retry.lookup.mock.calls.flat(2)).toContain(unreachable);
        expect(await reconciliation()).toMatchObject({ pending: false });
        expect(await stored(unreachable)).toEqual(before);
      }
    },
  );

  it('goes on with step 2 after its last committed batch when the lookup fails partway', async () => {
    // 150 stops that sort before the others, recorded by the system as the migrator would see them.
    const early = Array.from(
      { length: 150 },
      (_, index) => `019a5f30-0000-7000-8000-${String(index).padStart(12, '0')}`,
    );
    const migrator = new pg.Pool({ connectionString: migrationUrl, max: 1 });
    try {
      const client = await migrator.connect();
      try {
        await client.query('begin');
        await client.query("set local app.system_access = 'on'");
        await client.query(
          `insert into organization_deletions (organization_id, applied_sequence, webhooks_stopped)
           select id, 1, true from unnest($1::uuid[]) as ids(id)`,
          [early],
        );
        await client.query('commit');
      } finally {
        client.release();
      }
    } finally {
      await migrator.end();
    }
    const first = reads(undefined, (organizationIds) =>
      organizationIds.includes(early[0] ?? '')
        ? // The early stops are unknown or still pending at the same sequence: all kept.
          Promise.resolve({
            items: organizationIds.slice(50).map((organizationId) => ({
              organizationId,
              state: { status: 'pending-deletion' as const, sequence: 1, deleteAt },
            })),
            unknown: organizationIds.slice(0, 50),
          })
        : Promise.reject(new Error('The organization deletion states lookup is unavailable.')),
    );

    await expect(fullScan(first, reporter())).resolves.toMatchObject({
      reconciliation: 'failed',
    });
    expect(first.lookup).toHaveBeenCalledTimes(2);
    expect(await reconciliation()).toMatchObject({
      pending: true,
      reconciliation_export_complete: true,
      reconciliation_stop_cursor: early[99],
    });

    const retry = reads();
    await expect(nextRun(retry, reporter())).resolves.toMatchObject({
      reconciliation: 'complete',
    });
    const looked = retry.lookup.mock.calls.flat(2);
    expect(looked[0]).toBe(early[100]);
    expect(looked).not.toContain(early[99]);
    expect(looked).toContain(unknownStop);
    expect(await reconciliation()).toMatchObject({
      pending: false,
      reconciliation_stop_cursor: null,
    });
  });

  it('walks a pending export longer than a run over several runs, from its stored cursor, finishing it before the next generation', async () => {
    const states = reads(
      (cursor) => {
        const index = cursor === null ? 0 : Number(cursor);
        return Promise.resolve({
          items:
            index === 0
              ? [{ organizationId: missedScheduling, deletionSequence: 2, deleteAt }]
              : [],
          nextCursor: index === 24 ? null : String(index + 1),
        });
      },
      (organizationIds) => Promise.resolve({ items: [], unknown: [...organizationIds] }),
    );

    await expect(fullScan(states, reporter())).resolves.toMatchObject({
      reconciliation: 'in-progress',
    });
    expect(states.page).toHaveBeenCalledTimes(20);
    expect(states.lookup).not.toHaveBeenCalled();
    const walking = await reconciliation();
    expect(walking).toMatchObject({
      pending: true,
      reconciliation_cursor: '20',
      reconciliation_export_complete: false,
    });

    // Another full scan ends meanwhile: the walk keeps its cursor and the next generation is due.
    await expect(fullScan(states, reporter())).resolves.toMatchObject({
      reconciliation: 'complete',
    });
    expect(states.page.mock.calls.slice(20)).toEqual([['20'], ['21'], ['22'], ['23'], ['24']]);
    // The stop listed by the first run of the walk is not looked up.
    const looked = states.lookup.mock.calls.flat(2);
    expect(looked).toContain(unknownStop);
    expect(looked).not.toContain(missedScheduling);
    // The generation due started with a new walk from the first page.
    expect(await reconciliation()).toMatchObject({
      pending: true,
      reconciliation_generation: Number(walking?.reconciliation_generation) + 1,
      reconciliation_listing: Number(walking?.reconciliation_listing) + 1,
      reconciliation_due: false,
      reconciliation_cursor: null,
      reconciliation_export_complete: false,
    });
    await expect(nextRun(states, reporter())).resolves.toMatchObject({
      reconciliation: 'in-progress',
    });
    expect(states.page.mock.calls.at(25)).toEqual([null]);
  });
});
