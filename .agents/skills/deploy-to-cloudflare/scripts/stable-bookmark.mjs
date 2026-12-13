import { setTimeout as delay } from 'node:timers/promises';

// In-flight streams can settle more than a minute after maintenance starts.
export const bookmarkWindowMs = 180_000;
const interval = 6000;

export async function waitForStableBookmark(read, now = () => performance.now(), wait = delay) {
  const deadline = now() + bookmarkWindowMs;
  let previous;
  let samples = 0;
  while (now() < deadline) {
    const bookmark = read(Math.max(1, Math.ceil(deadline - now())));
    if (typeof bookmark !== 'string' || !bookmark || /\s/.test(bookmark)) {
      throw new Error('Wrangler returned an invalid D1 Time Travel bookmark');
    }
    samples++;
    if (now() >= deadline) break;
    if (bookmark === previous) return bookmark;
    if (previous !== undefined) console.error(`D1 bookmark changed at sample ${samples}`);
    previous = bookmark;
    if (now() + interval >= deadline) break;
    await wait(interval);
  }
  throw new Error(`No stable D1 bookmark after ${samples} samples within the ${bookmarkWindowMs / 1000}-second window`);
}
