import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgPolicy,
  pgTable,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * The deletion state of each organization a deletion event reached, ordered by `deletionSequence`
 * ("Ordering of the deletion events", `asyncapi/organization-service.yaml`): whether its inbound
 * webhooks are ignored, the `deleteAt` of the scheduling that stopped them (`stop_delete_at`) with
 * the sequence of that scheduling (`stop_sequence`), and, once deleted for good, its tombstone, which
 * is never removed, with the attempts of the recovery to finish its erasure. The deadline counts only
 * while the webhooks are stopped without tombstone and `stop_sequence` equals `applied_sequence`: a
 * version without these columns leaves them behind at its transitions, so they have no check.
 */
export const organizationDeletions = pgTable(
  'organization_deletions',
  {
    organizationId: uuid('organization_id').primaryKey(),
    appliedSequence: integer('applied_sequence').notNull().default(0),
    webhooksStopped: boolean('webhooks_stopped').notNull().default(false),
    stopDeleteAt: timestamp('stop_delete_at', { withTimezone: true, precision: 3 }),
    stopSequence: integer('stop_sequence'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, precision: 3 }),
    erasedAt: timestamp('erased_at', { withTimezone: true, precision: 3 }),
    erasureAttempts: integer('erasure_attempts').notNull().default(0),
    erasureNextAttemptAt: timestamp('erasure_next_attempt_at', {
      withTimezone: true,
      precision: 3,
    }),
    createdAt: timestamp('created_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (table) => [
    check('organization_deletions_sequence_check', sql`${table.appliedSequence} >= 0`),
    check(
      'organization_deletions_tombstone_check',
      sql`(${table.deletedAt} is null or ${table.webhooksStopped}) and (${table.erasedAt} is null or ${table.deletedAt} is not null)`,
    ),
    check(
      'organization_deletions_erasure_check',
      sql`${table.erasureAttempts} >= 0 and (${table.erasureNextAttemptAt} is null or ${table.deletedAt} is not null)`,
    ),
    // The recovery lists the unfinished erasures due for a check, across organizations.
    index('organization_deletions_unfinished_erasure_index')
      .on(table.erasureNextAttemptAt.asc().nullsFirst(), table.organizationId)
      .where(sql`${table.deletedAt} is not null and ${table.erasedAt} is null`),
    // The recovery lists, across organizations, the stops whose deletion is a day overdue. Built
    // concurrently after the migrations (finishOrganizationDeletionMigration), not by 0010.
    index('organization_deletions_stop_delete_at_index')
      .on(table.stopDeleteAt, table.organizationId)
      .where(sql`${table.stopDeleteAt} is not null`),
    pgPolicy('organization_deletions_tenant_isolation', {
      using: sql`organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on'`,
      withCheck: sql`organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on'`,
    }),
  ],
).enableRLS();
