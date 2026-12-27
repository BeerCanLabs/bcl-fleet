// Writing a file in the data folder so that a portal stopped in the middle of a write loses nothing: the new content goes
// to a temporary file, which then replaces the old one in one step. Whoever reads the file sees the old content or the
// new content, never a part of it.
import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';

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
 */
export function writeDataFileSync(path: string, data: string): void {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, data);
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
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    markWrite(err);
    throw err;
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
