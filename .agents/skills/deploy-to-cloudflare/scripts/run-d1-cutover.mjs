import { spawn } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { parse } from 'jsonc-parser';

import { bookmarkWindowMs } from './stable-bookmark.mjs';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDirectory, '../../../..');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{40}$/;

function command(args, { capture = false, env = {}, timeout = 90_000 } = {}) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(args[0], args.slice(1), {
      cwd: root, detached: true, env: { ...process.env, CI: '1', ...env },
      stdio: ['ignore', capture ? 'pipe' : 'inherit', 'inherit'],
    });
    let output = '';
    let expired = false;
    if (capture) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => { output += chunk; });
    }
    const timer = setTimeout(() => {
      expired = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
        if (error.code !== 'ESRCH') reject(error);
      }
    }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolveCommand(output);
      else reject(new Error(`${args.slice(0, 4).join(' ')} ${expired ? 'timed out' : `exited with ${signal ?? code}`}`));
    });
  });
}

async function retryRead(read) {
  for (let attempt = 1; ; attempt++) {
    try { return await read(); } catch (error) {
      if (attempt === 3) throw error;
      await delay(1000);
    }
  }
}

const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function checkPrevious(origin, revision) {
  const bootstrap = revision.startsWith('Initial binding');
  await retryRead(async () => {
    const paths = bootstrap ? ['/api/deployment-probe'] : ['/api/health', '/api/deployment-readiness'];
    await Promise.all(paths.map(async path => {
      const url = new URL(path, origin);
      url.searchParams.set('probe', String(Date.now()));
      const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(6000) });
      if (response.status !== 200 || response.headers.has('x-floway-maintenance')) throw new Error(`Previous Worker returned HTTP ${response.status} at ${path}`);
      if (bootstrap) {
        if (await response.text() !== 'Hello World' || response.headers.get('x-floway-binding-probe') !== 'DB,FILES,IMAGES,KV,EXECUTION_DO') throw new Error('Invalid binding bootstrap response');
      } else {
        const data = await response.json();
        if (path === '/api/health' ? data?.status !== 'ok' || data.service !== 'floway' : data?.ready !== true) {
          throw new Error(`Invalid previous Worker response at ${path}`);
        }
      }
    }));
  });
}

export async function runCutover({ record, directory, config, files, run, note, verifyPrevious = checkPrevious, preflightOnly = false }) {
  const { worker, origin, databaseName, databaseId, previousVersion, previousRevision,
    previousMigration, maintenanceVersion, applicationVersion, revision } = record;
  const db = config.d1_databases?.find(binding => binding.binding === 'DB');
  if (!uuid.test(previousVersion) || !uuid.test(maintenanceVersion) || !uuid.test(applicationVersion)
    || new Set([previousVersion, maintenanceVersion, applicationVersion]).size !== 3
    || !sha.test(revision) || typeof previousRevision !== 'string' || !previousRevision
    || worker !== config.name || !uuid.test(databaseId) || !db || db.database_id !== databaseId
    || !databaseName || databaseName !== db.database_name || !files.length) throw new Error('Invalid release record or D1 binding');
  const url = new URL(origin);
  if (origin !== url.origin || url.protocol !== 'https:') throw new Error('Expected a production HTTPS origin');
  const wrangler = (...args) => ['pnpm', 'wrangler', ...args];
  const json = (...args) => retryRead(async () => JSON.parse(await run(wrangler(...args, '--json'), { capture: true, timeout: 20_000 })));
  const active = async () => {
    const result = await json('deployments', 'status');
    if (!uuid.test(result.id) || result.versions?.length !== 1 || result.versions[0].percentage !== 100
      || !uuid.test(result.versions[0].version_id)) throw new Error('Expected exactly one active Worker version at 100%');
    return { id: result.id, version: result.versions[0].version_id, message: result.annotations?.['workers/message'] };
  };
  const requireActive = async (expected) => {
    const current = await active();
    if (current.id !== expected.id || current.version !== expected.version) throw new Error(`Deployment changed to ${current.id} (${current.version}); operator state takes precedence`);
  };
  const verifyVersion = async (id, check) => {
    const version = await json('versions', 'view', id);
    const bindings = version.resources?.bindings?.filter(binding => binding.name === 'DB');
    if (version.id !== id || !check(version.annotations ?? {}) || bindings?.length !== 1
      || bindings[0].type !== 'd1' || bindings[0].id !== databaseId) throw new Error(`Unexpected version metadata or D1 binding for ${id}`);
    return version;
  };
  const verifyFallback = async () => {
    const source = record.previousSourceVersion;
    const matchesRevision = annotations => annotations['workers/message'] === previousRevision;
    if (source === undefined) return verifyVersion(previousVersion, matchesRevision);
    if (!uuid.test(source) || !sha.test(previousRevision) || [previousVersion, maintenanceVersion, applicationVersion].includes(source)) {
      throw new Error('Invalid source version for the previous dashboard deployment');
    }
    const [live, stamped] = await Promise.all([
      verifyVersion(previousVersion, annotations => annotations['workers/message'] === undefined && !annotations['workers/tag']),
      verifyVersion(source, matchesRevision),
    ]);
    const etag = stamped.resources.script?.etag;
    if (live.metadata?.source !== 'dash' || typeof etag !== 'string' || !etag || live.resources.script?.etag !== etag
      || !stamped.resources.script_runtime || !isDeepStrictEqual(live.resources.script_runtime, stamped.resources.script_runtime)
      || !isDeepStrictEqual(live.resources.bindings, stamped.resources.bindings)) {
      throw new Error('Dashboard deployment does not match the recorded source version');
    }
  };
  const rows = async (sql) => {
    const result = await json('d1', 'execute', 'DB', '--remote', '--command', sql);
    if (result.length !== 1 || result[0].success !== true || !Array.isArray(result[0].results)) throw new Error('Invalid D1 query response');
    return result[0].results;
  };
  const ledgerName = db.migrations_table ?? 'd1_migrations';
  const ledger = async () => {
    const table = await rows(`SELECT name FROM sqlite_master WHERE type='table' AND name='${ledgerName.replaceAll("'", "''")}'`);
    if (!table.length) return [];
    const entries = await rows(`SELECT name FROM "${ledgerName.replaceAll('"', '""')}" ORDER BY id`);
    if (!entries.every(row => typeof row.name === 'string')) throw new Error('Invalid D1 migration name');
    return entries.map(row => row.name);
  };
  const check = mode => run([process.execPath, join(scriptDirectory, 'check-worker.mjs'), mode, origin]);
  const deploy = (version, message) => run(wrangler('versions', 'deploy', `${version}@100%`, '--yes', '--message', message));
  const maintenanceMessage = `Floway D1 maintenance for ${applicationVersion}`;
  const bookmarkFile = join(directory, 'bookmark.json');
  if (existsSync(bookmarkFile)) throw new Error('The release directory already contains a rollback bookmark');
  const before = await ledger();
  if ((before.at(-1) ?? null) !== previousMigration) throw new Error('D1 differs from the recorded pre-migration ledger');
  const pending = files.filter(name => !before.includes(name));
  if (!pending.length) throw new Error('No pending D1 migrations for this cutover');
  await Promise.all([
    verifyFallback(),
    verifyVersion(maintenanceVersion, annotations => annotations['workers/tag'] === 'floway-d1-maintenance'
      && annotations['workers/message']?.endsWith(revision)),
    verifyVersion(applicationVersion, annotations => annotations['workers/message'] === revision
      && annotations['workers/tag'] !== 'floway-d1-maintenance'),
  ]);
  await verifyPrevious(origin, previousRevision);
  const original = await active();
  if (original.version !== previousVersion) throw new Error('The recorded previous version is no longer serving production');
  note('preflight', { original, before, pending });
  if (preflightOnly) return;
  let maintenance;
  let migrationStarted = false;
  let promotionAttempted = false;
  let bookmark;
  let app;
  const requireApplication = async () => {
    const current = await active();
    if (current.version !== applicationVersion || current.message !== revision || (app && current.id !== app.id)) {
      throw new Error('The intended application deployment is not active');
    }
    app = current;
  };
  const finish = async () => {
    await requireApplication();
    await check('ready');
    await requireActive(app);
    await run(wrangler('triggers', 'deploy'));
    await requireActive(app);
    note('complete', { deployment: app.id, applicationVersion, revision });
  };
  try {
    note('select-maintenance');
    await deploy(maintenanceVersion, maintenanceMessage);
    maintenance = await active();
    if (maintenance.version !== maintenanceVersion || maintenance.message !== maintenanceMessage) throw new Error('Expected the pinned maintenance deployment');
    note('maintenance-active', { deployment: maintenance.id });
    await check('maintenance');
    await run([process.execPath, join(scriptDirectory, 'capture-bookmark.mjs'), databaseName, bookmarkFile], { timeout: bookmarkWindowMs + 15_000 });
    bookmark = JSON.parse(readFileSync(bookmarkFile, 'utf8')).bookmark;
    if (typeof bookmark !== 'string' || !bookmark || /\s/.test(bookmark)) throw new Error('Invalid pre-migration bookmark');
    await requireActive(maintenance);
    if (!equal(before, await ledger())) throw new Error('D1 migration history changed before cutover');
    note('migrating', { bookmark });
    migrationStarted = true;
    await run(['pnpm', 'run', 'db:migrate:remote'], { env: { FLOWAY_MAINTENANCE_VERSION_ID: maintenanceVersion }, timeout: 180_000 });
    await run(['pnpm', 'jiti', 'scripts/guard-cloudflare-release.ts', 'deploy']);
    await check('maintenance-ready');
    await requireActive(maintenance);
    // A timed-out activation may already have admitted application writes.
    note('promoting', { applicationVersion });
    promotionAttempted = true;
    await deploy(applicationVersion, revision);
    await finish();
  } catch (error) {
    note('cutover-error', { message: String(error) });
    try {
      const current = await active();
      if (promotionAttempted && current.version === applicationVersion && current.message === revision) {
        note('verify-activated-application');
        await finish();
        return;
      }
      if (current.id === original.id && !migrationStarted) {
        note('previous-still-active', { previousVersion });
        throw error;
      }
      // A fresh deployment id, even for the same Worker version, can be a manual intervention.
      if (current.version !== maintenanceVersion || current.message !== maintenanceMessage || (maintenance && current.id !== maintenance.id)) {
        throw new Error('Production ownership changed; no recovery mutation is safe');
      }
      if (promotionAttempted) {
        note('retry-application-selection');
        await check('maintenance-ready');
        await requireActive(current);
        await deploy(applicationVersion, revision);
        await finish();
        return;
      }
      const after = await ledger();
      if (migrationStarted) {
        const extra = after.slice(before.length);
        if (!bookmark || !equal(before.concat(pending.slice(0, extra.length)), after)) {
          throw new Error('Unexpected migration history; refusing automatic restore');
        }
        // A failed migration request may still be in flight when the ledger is read. Restoring also cancels it.
        await check('maintenance');
        await requireActive(current);
        note('restore-bookmark', { bookmark });
        // Wrangler's interactive restore defaults to declining when stdin is closed. JSON mode performs the restore.
        const restored = JSON.parse(await run(wrangler('d1', 'time-travel', 'restore', databaseName, '--bookmark', bookmark, '--json'), {
          capture: true, timeout: 120_000,
        }));
        if (restored.bookmark !== bookmark) throw new Error('D1 restore returned an unexpected bookmark');
        note('database-restored', { bookmark, previousBookmark: restored.previous_bookmark });
        if (!equal(before, await ledger())) throw new Error('Restored D1 ledger differs from the saved original');
      } else if (!equal(before, after)) {
        throw new Error('D1 changed before our migration; refusing automatic recovery');
      }
      await requireActive(current);
      note('restore-previous-worker', { previousVersion });
      await deploy(previousVersion, 'Floway recovered previous application');
      const recovered = await active();
      if (recovered.version !== previousVersion) throw new Error('Previous Worker recovery was not confirmed');
      await verifyPrevious(origin, previousRevision);
      note('recovered-previous', { deployment: recovered.id, previousVersion });
    } catch (recoveryError) {
      if (recoveryError !== error) {
        note('recovery-uncertain', { message: String(recoveryError) });
        throw new AggregateError([error, recoveryError], 'Cutover failed and automatic recovery could not be confirmed');
      }
    }
    throw error;
  }
}

async function main() {
  const [id, option, ...extra] = process.argv.slice(2);
  if (!uuid.test(id ?? '') || (option !== undefined && option !== '--preflight') || extra.length) {
    throw new Error('Usage: node run-d1-cutover.mjs <APPLICATION_VERSION_UUID> [--preflight]');
  }
  const directory = join(root, '.wrangler', 'floway-rollouts', id);
  const read = file => readFileSync(file, 'utf8');
  const record = JSON.parse(read(join(directory, 'versions.json')));
  if (record.applicationVersion !== id) throw new Error('Release directory and application version differ');
  const configErrors = [];
  const config = parse(read(join(root, 'wrangler.jsonc')), configErrors);
  if (configErrors.length) throw new Error('Invalid wrangler.jsonc');
  const database = config.d1_databases?.find(binding => binding.binding === 'DB');
  if (!database) throw new Error('Missing production DB binding');
  const migrationsDir = database.migrations_dir ?? 'migrations';
  const files = readdirSync(resolve(root, migrationsDir)).filter(name => name.endsWith('.sql')).toSorted();
  if ((await command(['git', 'rev-parse', 'HEAD'], { capture: true })).trim() !== record.revision) throw new Error('Checkout revision differs from release');
  await command(['git', 'diff', '--quiet', 'HEAD', '--']);
  if ((await command(['git', 'ls-files', '--others', '--exclude-standard', '--', migrationsDir], { capture: true })).trim()) throw new Error('Uncommitted D1 migration files');
  if (option === '--preflight') {
    if (existsSync(join(directory, 'cutover.jsonl'))) throw new Error('Release already started');
    await runCutover({ record, directory, config, files, run: command, note: (stage, data) => console.log(stage, JSON.stringify(data)), preflightOnly: true });
    return;
  }
  const journal = openSync(join(directory, 'cutover.jsonl'), 'wx', 0o600);
  const note = (stage, data = {}) => {
    const line = JSON.stringify({ time: new Date().toISOString(), stage, ...data }) + '\n';
    writeSync(journal, line);
    fsyncSync(journal);
    process.stdout.write(line);
  };
  try {
    await runCutover({ record, directory, config, files, run: command, note });
  } finally {
    closeSync(journal);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();
