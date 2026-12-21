// JSON files in the portal data folder that keep state across a portal restart
// (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A kept file the portal cannot read is left unchanged, and the portal does not start with it. */
export class KeptFileError extends Error {
  constructor(message: string) {
    super(message + '. The portal did not start, and the file was left unchanged. Fix or restore the file, then start the portal again.');
  }
}

/** Reads a kept JSON file. Returns undefined when the file does not exist; throws KeptFileError when it cannot be read. */
export function readKeptJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new KeptFileError(file + ' cannot be read as JSON: ' + (err as Error).message);
  }
}

/** Writes a kept JSON file through a temporary file that replaces it in one step. */
export function writeKeptJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}
