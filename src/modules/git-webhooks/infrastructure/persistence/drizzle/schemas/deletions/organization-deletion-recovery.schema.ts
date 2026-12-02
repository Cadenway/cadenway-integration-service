import { sql } from 'drizzle-orm';
import { boolean, check, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Where the recovery of missed deletions stands in `listDeletedOrganizationsInternal`: the cursor
 * of its next page and its daily full scans. One row; it names no organization, so it has no
 * tenant policy.
 *
 * It also holds the reconciliation of the stops each finished full scan requests: the generation
 * last requested and the last one completed (pending while the first is greater), and, for the
 * pending generation, the cursor of `listPendingOrganizationDeletionsInternal` and whether that
 * export reached its end. The previous version neither reads nor writes these columns, so they
 * have defaults and no check.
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
    reconciliationCursor: text('reconciliation_cursor'),
    reconciliationExportComplete: boolean('reconciliation_export_complete')
      .notNull()
      .default(false),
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
