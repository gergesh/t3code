# Self-hosted relay on Durable Object SQLite

This fork keeps every piece of relay state in the SQLite database of one Durable Object,
`RelayObject`, instead of PlanetScale Postgres behind Hyperdrive. A self-hosted relay then needs
only a Cloudflare account (plus Clerk, and APNs/FCM if you want push).

## How it works

- [`src/durable/worker.ts`](./src/durable/worker.ts) is the deployed `Api` Worker. It owns the
  domain, queues, and crons, and hands every request, queue batch, and cron sweep to the single
  `RelayObject` named `relay`.
- [`src/durable/RelayObject.ts`](./src/durable/RelayObject.ts) builds upstream's relay runtime
  ([`src/runtime.ts`](./src/runtime.ts)) once per instance over its SQLite. Queue messages cannot
  cross RPC, so the object runs upstream's consumers on stand-ins and the Worker replays their
  `ack`/`retry` calls on the real messages.
- [`src/persistence/sqliteCore.ts`](./src/persistence/sqliteCore.ts) gives upstream's
  [`schema.ts`](./src/persistence/schema.ts) the `pg-core` builders it imports, built on
  `sqlite-core`. JSON columns are stored with sorted keys so equality behaves like `jsonb`.
- [`src/durable/relayDb.ts`](./src/durable/relayDb.ts) adds the Postgres-style `execute` the
  domain modules call. Every transaction holds the object's only SQLite connection until it ends,
  so transactions already run one at a time and the modules' advisory locks become no-ops.
- The Cloudflare 429 pause lives in the object's memory
  ([`src/durable/apiPause.ts`](./src/durable/apiPause.ts)): Cloudflare calls run inside
  transactions, and a row would roll back with the call that hit the limit.
- Durable Object SQLite binds at most 100 parameters per statement and rejects `BEGIN`/`SAVEPOINT`.
  The test double in [`testkit/SqliteRelayDb.ts`](./testkit/SqliteRelayDb.ts) enforces both, and
  every story runs against it.

Upstream's Postgres files (`src/worker.ts`, `src/db.ts`'s PlanetScale and Hyperdrive resources,
`migrations/postgres`, `testkit/PGliteRelayDb.ts`) stay in the tree, unused, so rebases do not
conflict on them. `src/databaseHealth.ts` (PlanetScale CPU and Hyperdrive sampling) is not wired.

## Options

- `RELAY_AXIOM_ENABLED=false` creates no Axiom datasets, tokens, monitors, or deploy markers. The
  relay exports no traces, accepts and drops mobile telemetry, and deploy writes only
  `T3CODE_RELAY_URL` into the repository `.env`.
- `RELAY_ACCOUNT_EMAIL_ENABLED=false` skips the `mail.<RELAY_API_ZONE_NAME>` sending domain.
  Account deletion still runs; the notice email is dropped.

## Deploying

1. Fill `infra/relay/.env` from [`.env.example`](./.env.example). PlanetScale variables are not
   needed. Cloudflare credentials come from your Alchemy profile or environment. Alchemy state
   stays unsealed in Cloudflare, as on the first Durable Object deploy, so no AWS key is needed.
2. `vp run --filter t3code-relay deploy -- --stage <stage>`. The object applies pending
   `migrations/sqlite` directories when it starts.

### Migration history

`migrations/sqlite/20261213020708_baseline` is what the first Durable Object deploy shipped, byte
for byte. Alchemy records each applied directory by name (with its hash) in the object's
`__alchemy_migrations` table and applies only names it has not recorded, so a deployed object runs
just the later migrations. Never edit, rename, or delete an applied directory; add a new one.
[`stories/DeployedUpgrade.story.ts`](./stories/DeployedUpgrade.story.ts) writes data on the
baseline, applies the rest, and checks links, tunnel recovery, devices, and pushes still work.

The Worker, `RelayObject` and its `relay` instance, queues, rate limits, mint key pair, and APNs job
secret keep the first deploy's logical ids, so state and issued tokens carry over. Deploying over a
stage that ran the Postgres stack instead removes its Hyperdrive config (and, outside `prod`, its
PlanetScale branch and role); Alchemy refuses to delete `prod`'s protected PlanetScale database, so
drop it from that stage's state yourself once its data is copied.

## Copying data from an existing Postgres relay

A new relay can start empty: hosts relink and devices re-register. Copying instead is a one-time
job that is not implemented here, because the object has no write path from outside:

1. Stop writes: deploy the new stack with the Worker answering 503, or pause the old one.
2. Read each table from Postgres. Skip `relay_dpop_proofs` (a replay cache that expires in minutes)
   and `relay_upstream_api_pauses` (now in memory); `relay_delivery_attempts` is diagnostics only.
3. Convert rows: booleans to `0`/`1`, `jsonb` to JSON text with keys sorted (as `sqliteCore.ts`
   writes it), `bigint` to numbers. Text columns copy as they are.
4. Write them through a temporary `RelayObject` method behind a secret, inserting at most
   `floor(100 / columns)` rows per statement, then remove the method and redeploy.

## Rebasing onto upstream

- `schema.ts` changes: generate a new SQLite migration from `infra/relay`:
  `pnpm exec drizzle-kit generate --dialect sqlite --schema ./src/persistence/schema.ts --out ./migrations/sqlite`.
  [`src/durable/schema.test.ts`](./src/durable/schema.test.ts) fails until the migrations match.
- `src/worker.ts` changes: port new bindings, layers, queues, and crons into
  `src/durable/RelayObject.ts` (runtime and bindings) and `src/durable/worker.ts` (triggers).
  Changes inside `src/runtime.ts` and the domain modules need no porting.
- New Postgres-only SQL in domain modules (casts, `greatest`, `for update`, more than 100
  parameters) fails the stories, which run on the SQLite test double.
