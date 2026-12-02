-- Nullable columns only. The partial index organization_deletions_stop_delete_at_index is built
-- concurrently by src/migrate.ts after this transaction commits (finishOrganizationDeletionMigration).
ALTER TABLE "organization_deletions" ADD COLUMN "stop_delete_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "stop_sequence" integer;
