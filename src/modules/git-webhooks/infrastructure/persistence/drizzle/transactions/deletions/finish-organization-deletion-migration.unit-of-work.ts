import type { PoolClient } from 'pg';

/** Index of `organization_deletions` that migration 0010 declares and this step builds. */
const stopIndex: { readonly name: string; readonly definition: string } = {
  name: 'organization_deletions_stop_delete_at_index',
  definition: `on public.organization_deletions using btree (stop_delete_at, organization_id)
    where stop_delete_at is not null`,
};

/**
 * Completes migration 0010 after the Drizzle transaction commits: builds the partial index of the
 * stops the recovery releases concurrently, so the deletion events and the webhook admissions that
 * write `organization_deletions` are never blocked behind the build. An index a failed earlier
 * build left invalid is dropped concurrently and built again; a valid one is left as it is, so the
 * step runs at every start of the migrator, under the migration lock the caller holds.
 *
 * @param client - A migrator session outside any transaction, released by the caller.
 */
export async function finishOrganizationDeletionMigration(client: PoolClient): Promise<void> {
  const state = await client.query<{ readonly valid: boolean }>(
    `select i.indisvalid as valid from pg_index i
       join pg_class c on c.oid = i.indexrelid
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname = $1`,
    [stopIndex.name],
  );
  const valid = state.rows[0]?.valid;
  if (valid === true) return;
  if (valid === false) await client.query(`drop index concurrently public.${stopIndex.name}`);
  await client.query(`create index concurrently ${stopIndex.name} ${stopIndex.definition}`);
}
