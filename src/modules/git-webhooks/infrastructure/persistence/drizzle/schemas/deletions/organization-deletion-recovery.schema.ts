import { sql } from 'drizzle-orm';
import { boolean, check, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Where the recovery of missed deletions stands in `listDeletedOrganizationsInternal`: the cursor
 * of its next page and its daily full scans. One row; it names no organization, so it has no
 * tenant policy.
 */
export const organizationDeletionRecovery = pgTable(
  'organization_deletion_recovery',
  {
    singleton: boolean('singleton').primaryKey(),
    cursor: text('cursor'),
    lastFullScanAt: timestamp('last_full_scan_at', { withTimezone: true, precision: 3 }),
    fullScanStartedAt: timestamp('full_scan_started_at', { withTimezone: true, precision: 3 }),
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
