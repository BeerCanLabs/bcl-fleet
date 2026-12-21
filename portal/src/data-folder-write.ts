// A file written directly with writeFileSync, not through a temporary file (docs/guided-setup.md,
// "A portal error when the data folder cannot be written or read leaves out the file path").
import { writeFileSync } from 'node:fs';

/** Set on a file system error that came from a direct write, so the portal can tell it from a failed read. */
const DATA_FOLDER_WRITE = Symbol.for('bcl-fleet.portal.dataFolderWrite');

/**
 * Writes a file in the data folder directly. When the write fails, the error is marked as a write, because a direct
 * write fails on `open` just as a read does, and the system call alone cannot tell them apart.
 */
export function writeDataFileSync(path: string, data: string): void {
  try {
    writeFileSync(path, data);
  } catch (err) {
    if (err && typeof err === 'object') {
      try { Object.defineProperty(err, DATA_FOLDER_WRITE, { value: true }); } catch { /* a frozen error stays unmarked */ }
    }
    throw err;
  }
}

/** True when the error came from writeDataFileSync. */
export function isDataFolderWrite(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as Record<symbol, unknown>)[DATA_FOLDER_WRITE] === true;
}
