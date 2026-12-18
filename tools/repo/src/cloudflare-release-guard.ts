import { deploymentSchemaQuery } from '@floway-dev/gateway-repo/deployment-schema';

const maintenanceTag = 'floway-d1-maintenance';

type Wrangler = (args: string[]) => unknown;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readRows = (wrangler: Wrangler, sql: string): Record<string, unknown>[] => {
  const reply = wrangler(['d1', 'execute', 'DB', '--remote', '--command', sql]);
  if (!Array.isArray(reply) || reply.length !== 1 || reply[0]?.success !== true
    || !Array.isArray(reply[0].results) || !reply[0].results.every(isRecord)) {
    throw new Error('Wrangler returned an invalid D1 query response');
  }
  return reply[0].results;
};

export const guardCloudflareRelease = (
  operation: 'deploy' | 'migrate',
  localMigrations: readonly string[],
  { ledger, databaseId, maintenanceVersionId }: { ledger: string; databaseId: string; maintenanceVersionId?: string | undefined },
  wrangler: Wrangler,
): void => {
  if (localMigrations.length === 0) throw new Error('The configured Floway migrations directory contains no SQL files');
  // A new D1 database has no ledger until Wrangler applies its first migration.
  const catalog = readRows(wrangler, `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '${ledger.replaceAll("'", "''")}' COLLATE NOCASE) AS has_ledger`);
  const exists = catalog[0]?.has_ledger;
  if (catalog.length !== 1 || (exists !== 0 && exists !== 1)) throw new Error('D1 did not report whether its migration ledger exists');
  const rows = exists === 0 ? [] : readRows(wrangler, `SELECT name FROM "${ledger.replaceAll('"', '""')}" ORDER BY id`);
  const applied = new Set(rows.map(row => {
    if (typeof row.name !== 'string') throw new Error('D1 returned an invalid migration filename');
    return row.name;
  }));
  const pending = localMigrations.filter(name => !applied.has(name));
  if (pending.length === 0) {
    if (operation === 'deploy') readRows(wrangler, deploymentSchemaQuery);
    return;
  }
  if (operation === 'deploy') throw new Error(`Floway release requires these D1 migrations: ${pending.join(', ')}`);

  const deployment = wrangler(['deployments', 'status']);
  const versions = isRecord(deployment) ? deployment.versions : undefined;
  if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100
    || typeof versions[0].version_id !== 'string' || !versions[0].version_id) {
    throw new Error('Remote D1 migration requires a single maintenance version serving 100% of traffic');
  }
  const id: string = versions[0].version_id;
  if (maintenanceVersionId !== undefined && id !== maintenanceVersionId) {
    throw new Error(`Active maintenance version ${id} differs from the requested version ${maintenanceVersionId}`);
  }
  const version = wrangler(['versions', 'view', id]);
  if (!isRecord(version) || version.id !== id || !isRecord(version.annotations) || version.annotations['workers/tag'] !== maintenanceTag) {
    throw new Error(`Remote D1 migration requires the active Worker version to be tagged ${maintenanceTag}`);
  }
  const bindings = isRecord(version.resources) ? version.resources.bindings : undefined;
  const databases = Array.isArray(bindings) ? bindings.filter(binding => isRecord(binding) && binding.name === 'DB') : [];
  if (databases.length !== 1 || databases[0].type !== 'd1' || databases[0].id !== databaseId) {
    throw new Error(`The active maintenance Worker's DB binding must target D1 database ${databaseId}`);
  }
};
