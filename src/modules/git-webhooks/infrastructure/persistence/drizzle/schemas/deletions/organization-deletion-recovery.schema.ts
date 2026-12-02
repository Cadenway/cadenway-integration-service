import { sql } from 'drizzle-orm';
import { boolean, check, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * The one cursor of the recovery of missed deletions through `listDeletedOrganizationsInternal`.
 * It names no organization, so it has no tenant policy.
 */
export const organizationDeletionRecovery = pgTable(
  'organization_deletion_recovery',
  {
    singleton: boolean('singleton').primaryKey(),
    cursor: text('cursor').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, precision: 3 }).notNull().defaultNow(),
  },
  (table) => [
    check('organization_deletion_recovery_singleton_check', sql`${table.singleton}`),
    check(
      'organization_deletion_recovery_cursor_check',
      sql`char_length(${table.cursor}) between 1 and 1024`,
    ),
  ],
);
