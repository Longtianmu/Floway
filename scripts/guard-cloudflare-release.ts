import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse, type ParseError } from 'jsonc-parser';

import { guardCloudflareRelease } from '../tools/src/cloudflare-release-guard.ts';

const operation = process.argv[2];
if (process.argv.length !== 3 || (operation !== 'deploy' && operation !== 'migrate')) {
  throw new Error('Usage: pnpm jiti scripts/guard-cloudflare-release.ts <deploy|migrate>');
}

const root = fileURLToPath(new URL('../', import.meta.url));
const configPath = resolve(root, 'wrangler.jsonc');
const errors: ParseError[] = [];
const config = parse(readFileSync(configPath, 'utf8'), errors) as {
  d1_databases?: { binding: string; database_id: string; migrations_dir?: string; migrations_table?: string }[];
};
if (errors.length > 0 || !Array.isArray(config?.d1_databases)) throw new Error('Invalid D1 configuration in wrangler.jsonc');
const database = config.d1_databases.find(entry => entry.binding === 'DB');
if (typeof database?.database_id !== 'string' || !database.database_id.trim()) throw new Error('wrangler.jsonc has no D1 database_id for DB');
const migrations = readdirSync(resolve(root, database.migrations_dir ?? 'migrations'))
  .filter(name => name.endsWith('.sql')).toSorted();

const wrangler = createRequire(import.meta.url).resolve('wrangler/bin/wrangler.js');
guardCloudflareRelease(operation, migrations, {
  ledger: database.migrations_table ?? 'd1_migrations',
  databaseId: database.database_id,
  maintenanceVersionId: process.env.FLOWAY_MAINTENANCE_VERSION_ID,
}, args => {
  const stdout = execFileSync(process.execPath, [wrangler, ...args, '--config', configPath, '--json'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  });
  return JSON.parse(stdout) as unknown;
});
