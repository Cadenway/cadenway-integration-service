import { sql } from 'drizzle-orm';
import { boolean, check, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Where the recovery of missed deletions stands in `listDeletedOrganizationsInternal`: the cursor
 * of its next page and its daily full scans. One row; it names no organization, so it has no
 * tenant policy.
 *
 * It also holds the reconciliation of the stops each finished full scan requests: the generation
 * last started and the last one completed (pending while the first is greater), whether another
 * is due once it completes, and, for the pending generation, its current walk of
 * `listPendingOrganizationDeletionsInternal` (unique across generations) with its cursor and
 * whether it reached the end, and the last organization step 2 confirmed. The previous version
 * neither reads nor writes these columns, so they have defaults and no check.
 */
export const organizationDeletionRecovery = pgTable(
  'organization_deletion_recovery',
  {
    singleton: boolean('singleton').primaryKey(),
    cursor: text('cursor'),
    lastFullScanAt: timestamp('last_full_scan_at', { withTimezone: true, precision: 3 }),
    fullScanStartedAt: timestamp('full_scan_started_at', { withTimezone: true, precision: 3 }),
    reconciliationGeneration: integer('reconciliation_generation').notNull().default(0),
    reconciledGeneration: integer('reconciled_generation').notNull().default(0),
    reconciliationDue: boolean('reconciliation_due').notNull().default(false),
    reconciliationListing: integer('reconciliation_listing').notNull().default(0),
    reconciliationCursor: text('reconciliation_cursor'),
    reconciliationExportComplete: boolean('reconciliation_export_complete')
      .notNull()
      .default(false),
    reconciliationStopCursor: uuid('reconciliation_stop_cursor'),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (table) => [
    check('organization_deletion_recovery_singleton_check', sql`${table.singleton}`),
    check(
      'organization_deletion_recovery_cursor_check',
      sql`${table.cursor} is null or char_length(${table.cursor}) between 1 and 1024`,
    ),
  ],
);
