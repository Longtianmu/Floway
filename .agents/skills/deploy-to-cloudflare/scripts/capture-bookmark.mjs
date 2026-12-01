import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [database, destination, ...extra] = process.argv.slice(2);
if (!database || database.startsWith('-') || !destination || extra.length > 0) {
  throw new Error('Usage: node capture-bookmark.mjs <DB_NAME> <BOOKMARK_JSON_PATH>');
}

const interval = 6000;
const deadline = performance.now() + 60_000;
let previous;
let stable;
let samples = 0;
while (performance.now() < deadline) {
  const output = execFileSync('pnpm', ['wrangler', 'd1', 'time-travel', 'info', database, '--json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    timeout: Math.max(1, Math.ceil(deadline - performance.now())), killSignal: 'SIGKILL',
  });
  const bookmark = JSON.parse(output)?.bookmark;
  if (typeof bookmark !== 'string' || !bookmark || /\s/.test(bookmark)) {
    throw new Error('Wrangler returned an invalid D1 Time Travel bookmark');
  }
  samples++;
  if (bookmark === previous) {
    stable = bookmark;
    break;
  }
  if (previous !== undefined) console.error(`D1 bookmark changed at sample ${samples}`);
  previous = bookmark;
  if (performance.now() + interval >= deadline) break;
  await delay(interval);
}
if (stable === undefined) throw new Error(`No stable D1 bookmark after ${samples} samples within the 60-second window`);

const directory = dirname(destination);
await mkdir(directory, { recursive: true, mode: 0o700 });
const temporary = await mkdtemp(join(directory, '.bookmark-'));
const record = `${JSON.stringify({ bookmark: stable })}\n`;
try {
  const file = join(temporary, 'bookmark.json');
  await writeFile(file, record, { mode: 0o600, flush: true });
  // A hard link publishes the complete record atomically and refuses an existing destination.
  await link(file, destination);
} finally {
  await rm(temporary, { recursive: true });
}
process.stdout.write(record);
