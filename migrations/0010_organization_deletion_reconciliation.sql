-- New columns only, each nullable or with a default and no check, so the previous version keeps
-- writing and loading every row. The partial index organization_deletions_stop_index is built
-- concurrently by src/migrate.ts after this transaction commits (finishOrganizationDeletionMigration).
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciled_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_listing" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_cursor" text;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_export_complete" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletion_recovery" ADD COLUMN "reconciliation_stop_cursor" uuid;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "stop_delete_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "stop_sequence" integer;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "final_deletion_observed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "final_deletion_sequence" integer;--> statement-breakpoint
ALTER TABLE "organization_deletions" ADD COLUMN "reconciliation_listing" integer;
