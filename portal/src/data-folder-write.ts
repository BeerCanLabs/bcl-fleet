// Writing a file in the data folder so that a portal stopped in the middle of a write loses nothing: the new content goes
// to a temporary file, which then replaces the old one in one step. Whoever reads the file sees the old content or the
// new content, never a part of it.
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

/** Set on a file system error from these writes, so the portal can tell it from a failed read. */
const DATA_FOLDER_WRITE = Symbol.for('bcl-fleet.portal.dataFolderWrite');

function markWrite(err: unknown): void {
  if (err && typeof err === 'object') {
    try { Object.defineProperty(err, DATA_FOLDER_WRITE, { value: true }); } catch { /* a frozen error stays unmarked */ }
  }
}

/**
 * Replaces a file in the data folder. When it fails, the file is as it was and the error is marked as a write
 * (docs/guided-setup.md, "A portal error when the data folder cannot be written or read leaves out the file path").
 * The content is on the disk before it replaces the old file. `tmp` names the temporary file for a caller that holds a
 * lock on the file; otherwise each write has its own, so two portals on one folder do not share one.
 * `mode` is for a file that only the portal may read.
 */
export function writeDataFileSync(path: string, data: string, tmp = `${path}.${process.pid}.${randomUUID()}.tmp`, mode = 0o666): void {
  try {
    const fd = openSync(tmp, 'w', mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* it was not made */ }
    markWrite(err);
    throw err;
  }
}

/** The same without holding up the portal. Two writes at once do not share a temporary file. */
export async function writeDataFile(path: string, data: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const file = await open(tmp, 'w');
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    markWrite(err);
    throw err;
  }
}

const LEFTOVER_AGE_MS = 60 * 60 * 1000;

/** Removes temporary files a stopped portal left in the data folder over an hour ago. Called once, at start. */
export function removeLeftoverTemporaryFiles(dir: string, depth = 2): void {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { if (depth > 0) removeLeftoverTemporaryFiles(path, depth - 1); continue; }
    // Only names this module makes: <file>.json.<pid>.<uuid>.tmp
    if (!/\.json\.\d+\.[0-9a-f-]{36}\.tmp$/.test(entry.name)) continue;
    try { if (Date.now() - statSync(path).mtimeMs > LEFTOVER_AGE_MS) unlinkSync(path); } catch { /* gone, or not ours to remove */ }
  }
}

/** Runs changes one at a time, so a change that reads a file and writes it back does not lose another one's. */
export class ChangeQueue {
  private last: Promise<unknown> = Promise.resolve();
  run<T>(change: () => Promise<T>): Promise<T> {
    const next = this.last.then(change, change);
    this.last = next.catch(() => {});
    return next;
  }
}

/** True when the error came from one of these writes. */
export function isDataFolderWrite(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[DATA_FOLDER_WRITE] === true;
}
