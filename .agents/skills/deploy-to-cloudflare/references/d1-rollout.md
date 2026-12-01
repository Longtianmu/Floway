# Publish with D1 migrations

Use the reviewed command-file procedure for each remote change. Resolve each placeholder to a literal value when its preceding stage finishes. The application and maintenance versions must use the intended Worker, D1 binding, assets, and existing Durable Object namespace.

## Stage while Floway serves traffic

Install with `pnpm install --frozen-lockfile`, verify `pnpm jiti scripts/require-wrangler-config.ts`, and run `pnpm run build:web`. Verify the source matches the intended Git revision and pre-upload both versions from that checkout.

```bash
pnpm wrangler versions upload --minify --message <GIT_REVISION> && \
pnpm wrangler versions upload apps/platform-cloudflare/maintenance.ts --minify --tag floway-d1-maintenance --message "D1 maintenance for <GIT_REVISION>"
```

Read both returned Worker version IDs. Check the application message, maintenance tag, and both D1 database IDs with `pnpm wrangler versions view <VERSION_ID> --json`. Record the currently serving version as the code fallback. For an initial installation this is the binding probe. Version upload preserves the live traffic allocation. [Cloudflare deployment management](https://developers.cloudflare.com/workers/versions-and-deployments/deployment-management/)

Before diverting traffic, create a version-specific local directory under `.wrangler/floway-rollouts/<APPLICATION_ID>/`. Save the Worker name, production origin, D1 ID, original version, original migration, maintenance version, application version and Git revision in `versions.json`. Pre-review the maintenance and promotion command files while Floway still serves requests.

## Migrate under maintenance

1. Switch all traffic to the staged maintenance version. Confirm its retryable HTTP 503 on an ordinary API route, then capture the pre-migration bookmark once D1 shows the same bookmark on successive samples.

   ```bash
   pnpm wrangler versions deploy <MAINTENANCE_ID>@100% --yes --message "Floway D1 maintenance" && \
   node .agents/skills/deploy-to-cloudflare/scripts/check-worker.mjs maintenance <ORIGIN> && \
   node .agents/skills/deploy-to-cloudflare/scripts/capture-bookmark.mjs <DB_NAME> .wrangler/floway-rollouts/<APPLICATION_ID>/bookmark.json
   ```

   The maintenance version pauses new gateway calls and cron work. The bookmark samples check for ongoing writes. If D1 keeps changing, inspect active writers before migrating. Cloudflare propagates deployments across locations, and requests already in flight may still finish during the transition. Keep the operator informed of the maintenance window. [Cloudflare version skew](https://developers.cloudflare.com/workers/versions-and-deployments/version-skew/)

2. Read the bookmark and report the ordered recovery commands below with resolved values. Apply the pending files while maintenance is active, verify the ledger and the schema using the maintenance Worker's actual D1 binding, then select the pre-uploaded application.

   ```bash
   FLOWAY_MAINTENANCE_VERSION_ID=<MAINTENANCE_ID> pnpm run db:migrate:remote && \
   pnpm jiti scripts/guard-cloudflare-release.ts deploy && \
   node .agents/skills/deploy-to-cloudflare/scripts/check-worker.mjs maintenance-ready <ORIGIN> && \
   pnpm wrangler versions deploy <APPLICATION_ID>@100% --yes --message <GIT_REVISION> && \
   node .agents/skills/deploy-to-cloudflare/scripts/check-worker.mjs ready <ORIGIN>
   ```

3. Apply the checked configuration's routes and cron schedule with `pnpm wrangler triggers deploy`. Verify the active application version, live readiness and zero pending migrations. If an existing authenticated Floway client is available, use its upstream list as an additional read-only check.

## Retry and rollback

On failure or after an interruption, read the active version, pending migration names and production responses. Match the active maintenance or application ID, D1 ID and Worker name to the local rollout record. Preserve its original fallback version and bookmark across retries. If no bookmark exists yet, verify the original migration ledger before capturing it. If migrations have already advanced and the original record is unavailable, reconstruct the pre-migration bookmark and original application from deployment history and the operator’s recorded output before restoring anything. While maintenance serves, migration application can resume from the first pending file. After the schema checks pass, reuse the staged application version. If the activated application fails its readiness check, return to the staged maintenance version while diagnosing.

Before any database change, recovery only needs the previous Worker version. After a schema change, route to maintenance before restoring D1, then restore the matching Worker. A Time Travel restore reverts writes since the bookmark. Account for any traffic served after the upgrade when deciding whether to restore. [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

```bash
pnpm wrangler versions deploy <MAINTENANCE_ID>@100% --yes --message "Floway D1 maintenance" && \
node .agents/skills/deploy-to-cloudflare/scripts/check-worker.mjs maintenance <ORIGIN> && \
CI=1 pnpm wrangler d1 time-travel restore <DB_NAME> --bookmark <BOOKMARK> && \
CI=1 pnpm wrangler rollback <PREVIOUS_VERSION_ID> -m "Emergency rollback"
```

Read the restore and deployment results and verify a representative read path supported by the previous application, or the binding probe path for a first deployment.
