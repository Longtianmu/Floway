import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const [mode, input, ...extra] = process.argv.slice(2);
if (!['maintenance', 'maintenance-ready', 'ready'].includes(mode) || !input || extra.length > 0) {
  throw new Error('Usage: node check-worker.mjs maintenance|maintenance-ready|ready <origin>');
}
const origin = new URL(input);
if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
  throw new Error('Expected an HTTP(S) origin without credentials, path, query, or fragment');
}

async function check() {
  const url = new URL(mode === 'maintenance' ? '/api/upstreams' : '/api/deployment-readiness', origin);
  url.searchParams.set('probe', randomUUID());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Worker readiness request timed out')), 5000);
  try {
    const response = await fetch(url, {
      method: 'GET', cache: 'no-store', redirect: 'error', signal: controller.signal,
      headers: { 'cache-control': 'no-cache' },
    });
    const expectedStatus = mode === 'maintenance' ? 503 : 200;
    if (response.status !== expectedStatus) throw new Error(`Expected HTTP ${expectedStatus}, received ${response.status}`);
    const directives = (response.headers.get('cache-control') ?? '').toLowerCase().split(',').map(value => value.trim());
    if (!directives.includes('no-store')) throw new Error('Missing Cache-Control: no-store');
    const marker = response.headers.get('x-floway-maintenance');
    if (mode === 'ready' && marker !== null) throw new Error('The active response still carries a maintenance marker');
    if (mode !== 'ready' && marker !== '1') throw new Error('Missing Floway maintenance marker');
    if (mode === 'maintenance') {
      const retryAfter = response.headers.get('retry-after') ?? '';
      if (!/^\d+$/.test(retryAfter) || Number(retryAfter) <= 0) throw new Error('Expected a positive Retry-After in seconds');
    } else {
      const data = await response.json();
      if (data?.ready !== true || Object.keys(data).length !== 1) throw new Error('Expected a JSON response of {"ready":true}');
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

const attempts = 6;
for (let attempt = 1; attempt <= attempts; attempt++) {
  try {
    await check();
    console.log(`Verified Floway ${mode} at ${origin.origin} (attempt ${attempt})`);
    break;
  } catch (error) {
    if (attempt === attempts) throw new Error(`Failed to verify Floway ${mode} at ${origin.origin} after ${attempts} attempts`, { cause: error });
    console.error(`Floway ${mode} check ${attempt}/${attempts} failed:`, error.message);
    await delay(1000);
  }
}
