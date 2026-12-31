# Publish with D1 migrations

Use the reviewed command-file procedure for each remote change. Resolve each placeholder to a literal value when its preceding stage finishes. The application and maintenance versions must use the intended Worker, D1 binding, assets, and existing Durable Object namespace.

## Stage while Floway serves traffic

Install with `pnpm install --frozen-lockfile`, verify `pnpm jiti scripts/require-wrangler-config.ts`, and run `pnpm run build:web`. Verify the source matches the intended Git revision and pre-upload both versions from that checkout.

```bash
pnpm wrangler versions upload platforms/cloudflare/maintenance.ts --minify --tag floway-d1-maintenance --message "Temporary maintenance (HTTP 503) for <GIT_REVISION>" && \
pnpm wrangler versions upload --minify --message <GIT_REVISION>
```

Read both returned Worker version IDs. Check the application message, maintenance tag, and both D1 database IDs with `pnpm wrangler versions view <VERSION_ID> --json`. Record the currently serving version as the code fallback. Identify the application by its Git revision and exact version ID. The maintenance version returns HTTP 503 for gateway traffic. For an initial installation this is the binding probe. Version upload preserves the live traffic allocation. [Cloudflare deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)

Create a fresh private directory under `.wrangler/floway-rollouts/<APPLICATION_ID>/`. Write and review `versions.json` with the following fields taken from the preceding checks:

```json
{
  "worker": "<WORKER_NAME>",
  "origin": "<PRODUCTION_ORIGIN>",
  "databaseName": "<DB_NAME>",
  "databaseId": "<DB_ID>",
  "previousVersion": "<PREVIOUS_VERSION_ID>",
  "previousRevision": "<PREVIOUS_VERSION_MESSAGE>",
  "previousMigration": "<LAST_APPLIED_MIGRATION>",
  "maintenanceVersion": "<MAINTENANCE_ID>",
  "applicationVersion": "<APPLICATION_ID>",
  "revision": "<GIT_REVISION>"
}
```

Use JSON `null` for an empty migration ledger. The initial binding probe's message identifies the code fallback for a new installation.

If a dashboard placement change created an untagged version without a message, keep that live ID as `previousVersion`. Use `pnpm wrangler versions view <VERSION_ID> --json` to identify the prior version with the same script ETag, runtime and bindings and a Git revision in its message. Record its ID in `previousSourceVersion` and its revision in `previousRevision`. Preflight verifies both versions before changing traffic.

Run the read-only preflight while the old application is serving.

```bash
node .agents/skills/deploy-to-cloudflare/scripts/run-d1-cutover.mjs <APPLICATION_ID> --preflight
```

## Migrate under maintenance

Run the following through a single reviewed command file. When the operator or deployment client uses Floway's API, launch that file in an independent local process. Verify the same launcher can finish the read-only preflight after its parent exits. Give the process a closed stdin and a durable local log file. Inform the operator of the expected HTTP 503, the log location and the fact that migration and recovery proceed without another chat turn.

```bash
node .agents/skills/deploy-to-cloudflare/scripts/run-d1-cutover.mjs <APPLICATION_ID>
```

The controller selects the maintenance version, checks its public response, captures a stable bookmark, applies the pending migrations and checks the resulting schema against the live D1 binding. It then promotes the staged application, verifies its public readiness, and synchronizes routes and cron. The maintenance version pauses new gateway requests and cron work. Requests already in flight may still finish during the transition. [Cloudflare version skew](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/)

Follow `cutover.jsonl` in the version directory until it records a terminal result. Confirm the process exit status, active version, zero pending migrations and representative reads on the operator's production origin. Report the bookmark from this rollout's `bookmark.json`.

## Retry and rollback

On failure or after an interruption, read the active version, pending migration names and production responses. Match the active maintenance or application ID, D1 ID and Worker name to the local rollout record. Preserve its original fallback version and bookmark across retries. If no bookmark exists yet, verify the original migration ledger before capturing it. If migrations have already advanced and the original record is unavailable, reconstruct the pre-migration bookmark and original application from deployment history and the operator’s recorded output before restoring anything. While maintenance serves, migration application can resume from the first pending file. After the schema checks pass, reuse the staged application version. After application activation has been attempted, reconcile the actual deployment and readiness before any recovery. The controller avoids restoring an older database once application writes may have been admitted. A new operator deployment takes precedence over automatic recovery.

Before any database change, recovery only needs the previous Worker version. After a schema change, route to maintenance before restoring D1, then restore the matching Worker. A Time Travel restore reverts writes since the bookmark. Account for any traffic served after the upgrade when deciding whether to restore. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

```bash
pnpm wrangler versions deploy <MAINTENANCE_ID>@100% --yes --message "Floway D1 maintenance" && \
node .agents/skills/deploy-to-cloudflare/scripts/check-worker.mjs maintenance <ORIGIN> && \
CI=1 pnpm wrangler d1 time-travel restore <DB_NAME> --bookmark <BOOKMARK> --json && \
CI=1 pnpm wrangler rollback <PREVIOUS_VERSION_ID> -m "Emergency rollback"
```

Read the restore and deployment results and verify a representative read path supported by the previous application, or the binding probe path for a first deployment.
