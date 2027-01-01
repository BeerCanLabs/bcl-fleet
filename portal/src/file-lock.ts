// A lock file that lets one portal at a time change what several keep in one data folder.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const STALE_MS = 2 * 60_000;

/**
 * Takes the lock and gives back how to let it go; null when somebody else has it after `waitMs`. One that a stopped portal
 * left (older than `staleMs`) is taken away then, and the next try gets it.
 */
export function fileLock(path: string, waitMs = 0, staleMs = STALE_MS): (() => void) | null {
  const mine = randomUUID();
  mkdirSync(dirname(path), { recursive: true });
  for (let waited = 0; ; waited += 10) {
    try {
      writeFileSync(path, mine, { flag: 'wx' });
      return () => { try { if (readFileSync(path, 'utf8') === mine) unlinkSync(path); } catch { /* already gone */ } };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    if (waited >= waitMs) {
      try { if (Date.now() - statSync(path).mtimeMs > staleMs) unlinkSync(path); } catch { /* already gone */ }
      return null;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
