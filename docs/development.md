# Development and verification

[Documentation index](README.md) · [Repository overview](../.github/README.md) · [Repository instructions](../AGENTS.md)

## Bootstrap status

The application under `src/` runs on `@cadenway/nest-common` and `@cadenway/nest-messaging`: its
configuration is validated when the application is created, a failed start-up is one JSON line on
the standard error, it writes JSON log lines, starts OpenTelemetry before the application, requires
the internal token on every route but the health probes, connects to NATS as the `integration` user,
runs the outbox relay, and its readiness checks PostgreSQL and NATS. The one migration creates the
tables of the service kit, owned by the platform module (`src/modules/platform/MODULE.md`). No
business code, route or event exists yet: `@cadenway/contracts` defines no event of this service,
so nothing is published or consumed. The target architecture in this guide is what they must
follow. It calls no other service yet: `INTERNAL_TOKEN_ISSUER`, `INTERNAL_TOKEN_PRIVATE_JWK` and
`TASK_SERVICE_URL` are declared for its calls to task-service and read by nothing.

The commands below are the documented workflow. Inspect the repository's actual manifests and files before running them, and report unavailable checks rather than inventing replacements. Run Git, pnpm, build, and test commands with this repository as the working directory, never from the parent workspace.

## Before making a change

- The `MODULE.md` of the module you touch, and `src/app.module.ts` for the module list.
- `@cadenway/contracts` (installed) and `../cadenway-api-contracts`: `openapi/internal/integration-service.yaml` and `asyncapi/integration-service.yaml`.
- The [repositories document](https://claude.ai/artifact/BPinmYxoF3mbK8w9BMB43N), section "cadenway-integration-service", and the data model of the [integration guide](https://claude.ai/artifact/CpJHVCiFfF9j3KbHQ2S1Et).
- The mockup screens this service serves: Development panel of the task detail, PR chips on rows and cards, Organization › Integrations, Git automations.
- `package.json` for versions and scripts once the repository is bootstrapped. Do not restate
  versions elsewhere: a copy goes stale.

## Setup

Requirements: Node.js LTS and pnpm (versions in `package.json`), and Docker.

1. Clone this repository next to the other Cadenway repositories, flat, in one folder.
2. To run it with the rest of Cadenway, start the stack from `cadenway-ops`; it builds the sibling
   folders, this one included in the `full` profile. Follow its `docs/development.md`:

   ```bash
   cd ../cadenway-ops/compose
   cp .env.example .env                        # once
   docker compose run --rm internal-token-keys # once: the key pairs of the internal token
   docker compose --profile full up -d
   ```

3. To work on this repository alone, against its own PostgreSQL and NATS:

   ```bash
   pnpm install
   cp .env.example .env                        # once
   docker compose -f compose.dev.yaml up -d --wait
   pnpm migration:run                          # as integration_migrator; again after a pull that adds one
   pnpm start:dev                              # http://localhost:3018/health/ready
   ```

   `compose.dev.yaml` gives PostgreSQL the two roles of cadenway-ops: `integration_migrator` owns
   the database and runs the DDL, `integration_app` runs the service under row-level security. They
   are created on an empty volume; recreate an older one once with
   `docker compose -f compose.dev.yaml down --volumes`. When 5432 or 4222 is taken, start the stack
   with `DEV_POSTGRES_PORT` or `DEV_NATS_PORT` and change the URLs of `.env` to match.

   Its NATS has the authorization of the broker of cadenway-ops (`docs/messaging.md` there): a
   connection without a user is refused, and the `integration` user may publish the subjects of the
   entity this service owns (`evt.git.>`) and subscribe to `_INBOX.integration.>` and
   `rebuild.integration.>` only.
   `nats-streams` runs the stream script of cadenway-ops with the `admin` user: it creates
   `EVENTS`, `EVENTS_RESTRICTED` and `EVENTS_DLQ` once NATS is healthy, checks them every minute
   and is healthy while they exist. The service never creates a stream and refuses to start
   without `EVENTS`. To look at the streams:
   `docker compose -f compose.dev.yaml exec nats-streams nats stream ls`.

`pnpm start:dev` loads `.env` and starts the process the way the image does:
`node --max-old-space-size=160 --import @cadenway/nest-common/register --import ./dist/telemetry.js`
before `dist/main.js`. The register entry point installs the OpenTelemetry module hooks without an
`ExperimentalWarning`, `telemetry.js` starts the SDK, and the heap cap keeps the old generation at
about 60 % of the 256M of the container. The two commands carry the same flags and change together.

## Configuration

Validated at start-up against the schema of `src/config/app-config.ts`, inside `runApplication`: a
missing or invalid variable stops the process with one JSON line whose `issues` name it, never its
value. `.env.example` holds a working local value for each;
[cadenway-ops](https://github.com/Cadenway/cadenway-ops) (`docs/service-environment.md`) says where
each value comes from on a server.

| Variable                                              | Read by               | Value                                                                                                                                                            |
| ----------------------------------------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                | The service           | `3018`                                                                                                                                                           |
| `NODE_ENV`, `LOG_LEVEL`, `LOG_PRETTY`                 | The service           | `production`, `info` and `false` when unset                                                                                                                      |
| `DATABASE_URL`                                        | The service           | Application role `integration_app`                                                                                                                               |
| `MIGRATION_DATABASE_URL`                              | `src/migrate.ts` only | Migrator role `integration_migrator`; required once a migration exists. The GitOps agent passes it to the migration container only, never to the running service |
| `INTERNAL_TOKEN_AUDIENCE`                             | The service           | `integration-service`                                                                                                                                            |
| `INTERNAL_TOKEN_TRUSTED_ISSUERS`                      | The service           | One line of JSON: the public keys of each backend allowed to call it                                                                                             |
| `OTEL_EXPORTER_OTLP_ENDPOINT`                         | `src/telemetry.ts`    | OTLP over HTTP; unset, nothing leaves the process                                                                                                                |
| `NATS_URL`                                            | The service           | `nats://` URL of the broker                                                                                                                                      |
| `NATS_USER`, `NATS_PASSWORD`                          | The service           | User `integration` and its password; inbox prefix `_INBOX.integration`                                                                                           |
| `INTERNAL_TOKEN_ISSUER`, `INTERNAL_TOKEN_PRIVATE_JWK` | Nothing yet           | `integration-service` and its private key, to sign its calls once the first one is written                                                                       |
| `TASK_SERVICE_URL`                                    | Nothing yet           | The service it calls; `http://localhost:3013` locally                                                                                                            |
| `INTEGRATION_ORGANIZATION_DELETION_ENABLED`           | The service           | `false` by default; see [Organization deletion](#organization-deletion)                                                                                          |
| `ORGANIZATION_SERVICE_URL`                            | The service           | Origin of organization-service for the recovery of missed deletions; `http://localhost:3011` locally                                                             |

### Git link rollout

`GIT_LINK_EVENTS_ENABLED` (default `false`) turns on link recording and its facts, and
`GIT_LINK_PURGE_ENABLED` keeps task purges running while link admission pauses. Keep
`GIT_LINK_EVENTS_ENABLED` off during any deployment where this release and an earlier one both run,
during the GitOps agent's rolling replacement as during a rollback: a worker of an earlier release
can settle a newer head on a link and leave the previous head's checks on it. Turn it on only once
no earlier replica runs. To roll back, turn it off first, drain the link queues, then roll back. The
service logs a warning at start-up while the flag is on, as a reminder of this rule.

The signing variables join `src/config/app-config.ts` with the first call, as
`internalTokenSignerConfigShape` of the kit: `.env.example` cannot carry a private key, and a fresh
`pnpm start:dev` must start from it. Until then the private key stays commented out there; put a
workstation key (`INTEGRATION_SERVICE_INTERNAL_TOKEN_PRIVATE_JWK` of the command below) in `.env`.

### Organization deletion

`INTEGRATION_ORGANIZATION_DELETION_ENABLED` (default `false`) turns on the three durable consumers
of the deletion events of organization-service and the ten-minute recovery of missed deletions;
with it on, `ORGANIZATION_SERVICE_URL` and `INTERNAL_TOKEN_PRIVATE_JWK` are required. The erasure
and recovery workers run whatever the flag, so queued jobs drain. Turn it on only once:

- every replica runs this release or a later one: an earlier replica neither stops the webhooks of
  a pending deletion nor honors a tombstone, and its workers would keep dispatching, refreshing
  checks and submitting merge intents for the organization;
- the broker grants the `integration` user, for each handler `organization-deletion-scheduled`,
  `organization-deletion-cancelled` and `organization-deleted` on the subjects
  `evt.organization.deletion-scheduled.v1`, `evt.organization.deletion-cancelled.v1` and
  `evt.organization.deleted.v1`, the `CONSUMER.CREATE` (with its filter subject), `CONSUMER.INFO`,
  `CONSUMER.MSG.NEXT` and `ACK` subjects of the durable `integration-service__<handler>`, as for
  `integration-service__purge-task-git-links`. `compose.dev.yaml` already allows them locally;
- organization-service trusts the public key of the issuer `integration-service` for
  `GET /internal/v1/deleted-organizations`, which also admits it to
  `GET /internal/v1/pending-organization-deletions` and
  `POST /internal/v1/organization-deletion-states/lookup`. Until organization-service serves those
  two, each full scan logs that the reconciliation of the stops is incomplete and keeps every stop.

The signing credentials of the receivers of an erased organization stay in `GIT_WEBHOOK_RECEIVERS`,
which the service cannot change: the erasure removes their registration, so every delivery they sign
is refused, and logs a warning naming their binding IDs. Remove those entries from the deployment
configuration.

Each run of the recovery first gives a new erasure job to every tombstone whose erasure is
unfinished and whose jobs the queue gave up on, spacing the attempts of each from 10 minutes up to
a day, then reads the export from its cursor. Once a day it reads the export again from its first
page, and a cursor organization-service rejects starts that scan at once. Each full scan that
reaches its end requests a reconciliation of the stops of the inbound webhooks with the pending
deletions export and the deletion state lookup of organization-service, started at once or, while
one is pending, once it completes; every run works on it, at most 20 export pages and 20 lookups
at a time, from its stored cursors until it completes, so a failed read is retried ten minutes later
(see the module's `MODULE.md`). An erasure records its end only once no job of the
organization is waiting, retrying or running in a Git queue.

Migration `0010_organization_deletion_reconciliation` only adds columns, each nullable or with a
default and without a check, so the release before it keeps writing and loading every row during
a rolling replacement. That release ignores the reconciliation and the final-deletion fence,
though: it can apply a late scheduling or cancellation of an organization whose final deletion a
lookup already reported, and its own recovery never reconciles a stop. Once
`INTEGRATION_ORGANIZATION_DELETION_ENABLED` has been turned on (it never has been yet), this
release is the minimum rollback target.

Never roll back below this release, nor turn the flag off for good, while a deletion is pending or
an erasure is unfinished: an earlier release ignores both. On the database of the service, as the
migrator role, this must return `0` first. It counts every pending deletion, every tombstone whose
erasure has not recorded its end, whatever its other columns, and every erasure job still waiting,
retrying or running. `organization_deletions` forces row-level security, so without
`app.system_access` the migrator would see no row and read `0`:

```sql
begin read only;
set local app.system_access = 'on';
select
  (select count(*) from organization_deletions
    where erased_at is null and (deleted_at is not null or webhooks_stopped))
+ (select count(*) from pgboss.job
    where name = 'integration.erase-organization' and state in ('created', 'retry', 'active'))
  as blocking;
commit;
```

The organization deletion integration spec runs this query.

Even then, an earlier release no longer drops a late `task.purged.v1` of a deleted organization nor
refuses its registration: prefer a fix forward.

### Calling the service locally

Every route but `/health/*` requires an internal token. The key in `.env.example` is a placeholder
whose private half was discarded: the service starts, and every call answers 401. To call it, get a
key pair from cadenway-ops, never from this repository:

```bash
cd ../cadenway-ops/compose
docker compose run --rm internal-token-keys --print   # prints fresh pairs on the terminal only
```

Put the `API_GATEWAY_INTERNAL_TOKEN_PUBLIC_JWKS` value inside the array of
`INTERNAL_TOKEN_TRUSTED_ISSUERS` in `.env` (`{"api-gateway":[<value>]}`) and restart. Then sign a
token, valid 60 seconds, with the matching private key, from this repository's root:

```bash
PRIVATE_JWK='<API_GATEWAY_INTERNAL_TOKEN_PRIVATE_JWK>' node --input-type=module -e '
import { InternalTokenSigner } from "@cadenway/nest-common";
const signer = await InternalTokenSigner.create({
  issuer: "api-gateway",
  privateJwk: JSON.parse(process.env.PRIVATE_JWK),
});
console.log(await signer.sign("integration-service", {
  actor: { type: "user", id: "01938f6e-8a42-7d5b-b2c9-5e1f3a6d9c24" },
  organizationId: "01938f6e-6d1a-7c3e-9a51-2f0c4b8d7e10",
}));'
```

and send it as `Authorization: Bearer <token>`. Use a workstation key only: the keys of staging and
production stay in the secrets of cadenway-ops.

### Migrations

`pnpm migration:generate` writes the migrations from the `*.schema.ts` files of the modules
(`pnpm migration:generate --name <what_it_does>` names the file). drizzle-kit enables row-level
security on a table with a policy but never forces it: add
`ALTER TABLE "<table>" FORCE ROW LEVEL SECURITY;` to the generated file for every new tenant table
before it is merged, then never edit it again. An index on an existing table is built
concurrently, and a check on it added `NOT VALID`, by a step `src/migrate.ts` runs after the
Drizzle transaction commits, as `finishOutboxLeaseMigration` of the kit does for the outbox and
`finishIntegrationMigrations` for the Git link projection of migration 0008. `pnpm migration:run` builds and runs
`dist/migrate.js`, the command the GitOps agent runs in a one-off container before it starts a new
version; it connects as the migrator role of `MIGRATION_DATABASE_URL` and applies what the journal
does not list yet.

The tables of the service kit reach the migrations through the platform module: the outbox,
processed-ids and versions tables of `@cadenway/nest-messaging/outbox` and `idempotency_keys` of
`@cadenway/nest-common/database` are re-exported from
`src/modules/platform/infrastructure/persistence/`. A kit version that changes one ships a note
in its changeset: upgrade the package, generate, review the new migration.

### Integration tests

`pnpm test:integration` needs Docker. `tests/service-wiring.int-spec.ts` starts PostgreSQL, NATS
and `nats-streams` from `compose.dev.yaml` as a throwaway Compose project on free ports (the data
of the dev stack is never touched), applies the migrations with `src/migrate.ts` as the migrator
role, and assembles the application as `main.ts` does, as `integration_app` and the NATS user
`integration`. It checks the ownership and forced row-level security of the kit tables, that the
application role reads and writes the rows of its organization only, runs no DDL and cannot touch
the journal of drizzle-kit (schema `drizzle`), that the relay runs against an empty outbox, that
the broker enforces the permissions of cadenway-ops, the health routes (readiness 503 while NATS or
PostgreSQL is down and from the start of a shutdown, back to 200 once NATS returns) and the
internal token. It moves to the fixtures of `@cadenway/nest-testing` once that
package exports them.

## Git binding operations

Run the command from the built Integration image in a trusted operator session with its regular
`DATABASE_URL` configured for `integration_app`. Apply the regular migration first. The command
starts neither HTTP nor NATS. Pass the organization, receiver binding, provider and expected
revision on every invocation. Only pass non-secret identifiers. Signing credentials are managed
through the deployment configuration.

```sh
node dist/main.js git-binding register \
  --organization "$ORGANIZATION_ID" --binding "$BINDING_ID" --provider github --revision 1 \
  --repository "$GITHUB_REPOSITORY_ID" --installation "$GITHUB_INSTALLATION_ID" \
  --integration "$INTEGRATION_ID" --space "$SPACE_ID" --author "$MAPPING_AUTHOR_USER_ID"
```

Use a fresh UUIDv7 binding ID for a new receiver. A GitLab binding uses `--provider gitlab` and
omits `--installation`. The author is the account whose current task access is checked by Task
when the mapping runs. Repeating a registration with identical metadata is safe. To add another
repository, use its provider IDs with the same binding and current revision. An existing
repository mapping cannot be reassigned through the command.

Register before enabling the matching `GIT_WEBHOOK_RECEIVERS` entry and configuring the provider
endpoint. During rotation, prepare the provider and Integration configuration for revision
`N + 1`, then use `rotate` with `--revision N` to switch the database authority. The receiver stays
unavailable on any replica whose credential revision does not match. The change prevents
preparation and settlement at the previous revision. A Task request prepared before the change
can still apply at Task. For a strict cutover, pause incoming deliveries and wait for queued
and in-flight actions to settle before rotating or revoking the binding. Work fenced by an
old revision is not recreated by replaying the same provider delivery. A retry of the same
rotation is safe. Check a signed delivery at the new revision before retiring the old credential.

To revoke, run `revoke` with `--revision` set to the active revision. Revocation preserves
receipts and links and permanently disables the binding. Retiring the receiver entry and provider
endpoint can then happen independently. Use a new binding ID for a new registration. Both
`rotate` and `revoke` take only the receiver identifiers and revision.

Exit status 0 means the desired command is applied. Status 1 means a conflict or database
failure. Status 2 means invalid command metadata. Conflict output does not disclose the
organization that owns another binding.

## Minimum checks by change

The scripts below are this repository's contract. While the repository is being bootstrapped,
create them with these exact names; afterwards, use them and never an ad-hoc equivalent. Run the
narrowest check that covers the change first, then widen:

| Changed                         | Minimum check                                                |
| ------------------------------- | ------------------------------------------------------------ |
| Domain or use case code         | `pnpm test <module>`, then `pnpm test:coverage`              |
| Persistence, events, migrations | `pnpm test:integration <module>`                             |
| Routes                          | `pnpm test <module>/api` and the contract tests              |
| Any source                      | `pnpm format:check`, `pnpm lint`, `pnpm typecheck`           |
| Build or runtime configuration  | `pnpm build`, `docker compose -f compose.dev.yaml config -q` |
| Docs or agent instructions only | Scoped formatting and link review                            |

Report the commands you actually ran and their results; a check you did not run is reported as not
run.

## Full local quality gate

Run the commands below from this repository, in order, and stop at the first failure.
`pnpm quality` runs the package checks other than the integration suite and Compose validation.

```bash
pnpm format:check
pnpm test:lint
pnpm lint
pnpm typecheck
pnpm test:architecture
pnpm test:coverage
pnpm test:integration                    # PostgreSQL and NATS in Docker
pnpm build
docker compose -f compose.dev.yaml config -q
```

For a focused check, use `pnpm test "<path>"` for unit specs and
`pnpm test:integration "<path>"` for integration specs. Run both only when the path covers both
suites. Pass the path as one argument.

Report each command as passed, failed, not run or unavailable. When a test command runs,
include the executed count. Report `0 tests executed` as unverified even if the process exits
successfully. If a required dependency is unavailable, state what it prevented you from checking.

## Collaboration and release

- Trunk-based: work branches come from `main`, named `<type>/<lowercase-kebab-description>` with a
  type among `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`,
  `revert`; put the Cadenway task id first when there is one (`feat/cad-482-sso-screen`). Never an
  agent name as a prefix. Validate with `git check-ref-format --branch <name>`.
- Commits and PR titles follow Conventional Commits: `type(scope): subject`, English, imperative,
  lowercase subject, no trailing period, at most 100 characters; `!` only for a breaking change.
- Pull requests target `main` and are squash-merged after review and green CI. release-please opens the release pull request; its merge tags the version and publishes the image to GHCR, and deploys nothing. To deploy, run the deploy workflow of this repository (`.github/workflows/deploy.yml`) by hand with a released version and an environment (staging, or production after approval); it writes that version into cadenway-ops. Run it with an older version to roll back.
- Stage only the files of your task; preserve other people's changes in the working tree.

Keep credentials, private keys, decrypted environment files and Terraform state out of documentation and logs. Follow the hard limits in [AGENTS.md](../AGENTS.md); setup instructions do not authorize deployments or changes to real infrastructure.
