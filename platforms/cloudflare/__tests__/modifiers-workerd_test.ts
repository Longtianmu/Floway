import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { parse } from 'jsonc-parser';
import { expect, test } from 'vitest';

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const wranglerRequire = createRequire(require.resolve('wrangler/package.json'));

test('workerd evaluates CEL modifiers, including RE2 masking, streamed recovery and async review', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'floway-modifiers-workerd-'));
  try {
    const config = parse(await readFile(new URL('../../../wrangler.example.jsonc', import.meta.url), 'utf8')) as {
      compatibility_date: string;
      compatibility_flags: string[];
    };
    await execute(wranglerRequire.resolve('esbuild/bin/esbuild'), [
      fileURLToPath(new URL('./test-utils/modifiers-worker.ts', import.meta.url)),
      '--bundle', '--format=esm', '--platform=node', '--conditions=workerd,worker,import',
      `--outfile=${join(directory, 'worker.js')}`,
    ]);
    const configPath = join(directory, 'config.capnp');
    await writeFile(configPath, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "modifiers", worker = (
    compatibilityDate = ${JSON.stringify(config.compatibility_date)},
    compatibilityFlags = ${JSON.stringify(config.compatibility_flags)},
    modules = [(name = "worker.js", esModule = embed "worker.js")]
  ))]
);
`);
    const { stdout, stderr } = await execute(wranglerRequire.resolve('workerd/bin/workerd'), ['test', configPath], { timeout: 30_000 });
    const output = stdout + stderr;
    expect(output, output).not.toContain('[ FAIL ]');
    for (const name of ['masking', 'review', 'preview']) {
      expect(output, output).toContain(`[ PASS ] modifiers:${name}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 40_000);
