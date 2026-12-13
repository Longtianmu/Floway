import { execFileSync } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { waitForStableBookmark } from './stable-bookmark.mjs';

const [database, destination, ...extra] = process.argv.slice(2);
if (!database || database.startsWith('-') || !destination || extra.length > 0) {
  throw new Error('Usage: node capture-bookmark.mjs <DB_NAME> <BOOKMARK_JSON_PATH>');
}

const stable = await waitForStableBookmark(timeout => {
  const output = execFileSync('pnpm', ['wrangler', 'd1', 'time-travel', 'info', database, '--json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
    timeout, killSignal: 'SIGKILL',
  });
  return JSON.parse(output)?.bookmark;
});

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
