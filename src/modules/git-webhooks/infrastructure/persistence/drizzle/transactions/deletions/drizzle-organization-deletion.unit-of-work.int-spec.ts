import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { runWithOrganizationContext } from '@cadenway/nest-common';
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
import { ManageGitWebhookBinding } from '../../../../../application/use-cases/commands/bindings/manage-git-webhook-binding/manage-git-webhook-binding.use-case.js';
import { ApplyOrganizationDeletionEvent } from '../../../../../application/use-cases/commands/deletions/apply-organization-deletion-event/apply-organization-deletion-event.use-case.js';
import { EraseOrganizationGitData } from '../../../../../application/use-cases/commands/deletions/erase-organization-git-data/erase-organization-git-data.use-case.js';
import { RecoverDeletedOrganizations } from '../../../../../application/use-cases/commands/deletions/recover-deleted-organizations/recover-deleted-organizations.use-case.js';
import { PurgeTaskGitLinks } from '../../../../../application/use-cases/commands/purge/purge-task-git-links/purge-task-git-links.use-case.js';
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
/** An organization whose cancellation was missed two days after its deletion was due. */
const missedCancellation = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c70';
/** An organization whose deletion was due less than a day before the scan. */
const recentlyDue = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c80';
/** An organization whose stop the previous version cancelled and scheduled again. */
const staleDeadline = '019a5f40-2b6d-7e1a-8c3f-5d7e9a1b3c90';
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
    const recover = new RecoverDeletedOrganizations(work, { page }, () => clock.now, {
      report: vi.fn(),
    });

    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      resumed: 0,
      pages: 2,
      recorded: 1,
      released: [],
    });
    // Its first erasure job is still queued: the erasure is checked again later.
    await expect(recover.execute(new AbortController().signal)).resolves.toEqual({
      resumed: 0,
      pages: 1,
      recorded: 0,
      released: [],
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

  it('accepts again, after a full scan without its tombstone, webhooks stopped a day past their deletion', async () => {
    const scanStart = new Date('2027-01-05T12:00:00Z');
    const schedule = (organizationId: string, deleteAt: Date) =>
      apply.execute({
        kind: 'scheduled',
        organizationId,
        deletionSequence: 1,
        occurredAt: new Date('2026-12-04T12:00:00Z'),
        deleteAt,
      });
    await schedule(missedCancellation, new Date('2027-01-03T12:00:00Z'));
    await schedule(recentlyDue, new Date('2027-01-05T00:00:00Z'));
    await work.saveRecoveryState({
      cursor: 'cursor-1',
      lastFullScanAt: new Date('2027-01-03T12:00:00Z'),
      fullScanStartedAt: null,
    });
    const page = vi
      .fn<DeletedOrganizationsSource['page']>()
      .mockResolvedValue({ items: [], nextCursor: null });
    const recover = new RecoverDeletedOrganizations(work, { page }, () => scanStart, {
      report: vi.fn(),
    });

    await expect(recover.execute(new AbortController().signal)).resolves.toMatchObject({
      pages: 1,
      recorded: 0,
      released: [missedCancellation],
    });
    expect(page.mock.calls).toEqual([[null]]);
    const missed = await query(
      missedCancellation,
      'select applied_sequence, webhooks_stopped, stop_delete_at from organization_deletions',
    );
    expect(missed.rows).toEqual([
      { applied_sequence: 1, webhooks_stopped: false, stop_delete_at: null },
    ]);
    const recent = await query(
      recentlyDue,
      'select applied_sequence, webhooks_stopped, stop_delete_at from organization_deletions',
    );
    expect(recent.rows).toEqual([
      {
        applied_sequence: 1,
        webhooks_stopped: true,
        stop_delete_at: new Date('2027-01-05T00:00:00Z'),
      },
    ]);
    const recovery = await query(
      recentlyDue,
      'select last_full_scan_at, full_scan_started_at from organization_deletion_recovery',
    );
    expect(recovery.rows).toEqual([{ last_full_scan_at: scanStart, full_scan_started_at: null }]);
  });

  it('still applies a final deletion that arrives after the release of the stop', async () => {
    await expect(event('deleted', missedCancellation, 1)).resolves.toEqual({
      outcome: 'applied',
      erasureEnqueued: true,
    });

    const state = await query(
      missedCancellation,
      `select applied_sequence, webhooks_stopped, stop_delete_at, deleted_at
         from organization_deletions`,
    );
    expect(state.rows).toEqual([
      {
        applied_sequence: 1,
        webhooks_stopped: true,
        stop_delete_at: null,
        deleted_at: new Date('2027-01-01T10:00:00Z'),
      },
    ]);
  });

  it('ignores a deadline the previous version left behind when it cancelled and scheduled again', async () => {
    await apply.execute({
      kind: 'scheduled',
      organizationId: staleDeadline,
      deletionSequence: 1,
      occurredAt: new Date('2026-12-02T12:00:00Z'),
      deleteAt: new Date('2027-01-01T12:00:00Z'),
    });
    // The previous version writes neither stop_delete_at nor stop_sequence.
    await query(
      staleDeadline,
      'update organization_deletions set applied_sequence = 2, webhooks_stopped = false',
    );
    await query(
      staleDeadline,
      'update organization_deletions set applied_sequence = 3, webhooks_stopped = true',
    );
    await work.saveRecoveryState({
      cursor: 'cursor-1',
      lastFullScanAt: new Date('2027-01-08T12:00:00Z'),
      fullScanStartedAt: null,
    });
    const page = vi
      .fn<DeletedOrganizationsSource['page']>()
      .mockResolvedValue({ items: [], nextCursor: null });
    const recover = new RecoverDeletedOrganizations(
      work,
      { page },
      () => new Date('2027-01-10T12:00:00Z'),
      { report: vi.fn() },
    );

    const output = await recover.execute(new AbortController().signal);

    expect(output.released).not.toContain(staleDeadline);
    const stale = await work.inTenant(staleDeadline, (store) => store.find());
    expect(stale.snapshot).toMatchObject({
      appliedSequence: 3,
      webhooksStopped: true,
      stopDeleteAt: null,
    });
    await event('cancelled', staleDeadline, 4);
    const cancelled = await query(
      staleDeadline,
      'select webhooks_stopped, stop_delete_at, stop_sequence from organization_deletions',
    );
    expect(cancelled.rows).toEqual([
      { webhooks_stopped: false, stop_delete_at: null, stop_sequence: null },
    ]);
  });
});
