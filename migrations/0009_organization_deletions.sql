CREATE TABLE "organization_deletion_recovery" (
	"singleton" boolean PRIMARY KEY NOT NULL,
	"cursor" text,
	"last_full_scan_at" timestamp (3) with time zone,
	"full_scan_started_at" timestamp (3) with time zone,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_deletion_recovery_singleton_check" CHECK ("organization_deletion_recovery"."singleton"),
	CONSTRAINT "organization_deletion_recovery_cursor_check" CHECK ("organization_deletion_recovery"."cursor" is null or char_length("organization_deletion_recovery"."cursor") between 1 and 1024)
);
--> statement-breakpoint
CREATE TABLE "organization_deletions" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"applied_sequence" integer DEFAULT 0 NOT NULL,
	"webhooks_stopped" boolean DEFAULT false NOT NULL,
	"deleted_at" timestamp (3) with time zone,
	"erased_at" timestamp (3) with time zone,
	"erasure_attempts" integer DEFAULT 0 NOT NULL,
	"erasure_next_attempt_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organization_deletions_sequence_check" CHECK ("organization_deletions"."applied_sequence" >= 0),
	CONSTRAINT "organization_deletions_tombstone_check" CHECK (("organization_deletions"."deleted_at" is null or "organization_deletions"."webhooks_stopped") and ("organization_deletions"."erased_at" is null or "organization_deletions"."deleted_at" is not null)),
	CONSTRAINT "organization_deletions_erasure_check" CHECK ("organization_deletions"."erasure_attempts" >= 0 and ("organization_deletions"."erasure_next_attempt_at" is null or "organization_deletions"."deleted_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "organization_deletions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- drizzle-kit enables row-level security but does not force it; written by hand, as for every
-- tenant table, so the owner of the table is held to the policy too.
ALTER TABLE "organization_deletions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "organization_deletions_unfinished_erasure_index" ON "organization_deletions" USING btree ("erasure_next_attempt_at" NULLS FIRST,"organization_id") WHERE "organization_deletions"."deleted_at" is not null and "organization_deletions"."erased_at" is null;--> statement-breakpoint
CREATE POLICY "organization_deletions_tenant_isolation" ON "organization_deletions" AS PERMISSIVE FOR ALL TO public USING (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on') WITH CHECK (organization_id = nullif(current_setting('app.organization_id', true), '')::uuid or current_setting('app.system_access', true) = 'on');