-- Nullable or defaulted columns only. The partial index organization_deletions_stop_index is built
-- concurrently by src/migrate.ts after this transaction commits (finishOrganizationDeletionMigration).
ALTER TABLE "organization_deletions" ADD COLUMN "stop_delete_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "stop_sequence" integer;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "final_deletion_observed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "final_deletion_sequence" integer;
