// JSON files in the portal data folder that keep state across a portal restart
// (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeDataFileSync } from './data-folder-write.ts';

export { DamagedFileError, parseDataFile } from '../../thanos/src/damaged-file.ts';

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
    // The parser's message quotes the file.
    throw new KeptFileError(file + (err instanceof SyntaxError ? ' cannot be read as JSON' : ' cannot be read: ' + (err as Error).message));
  }
}

/** Writes a kept JSON file through a temporary file that replaces it in one step. */
export function writeKeptJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeDataFileSync(file, JSON.stringify(value, null, 2) + '\n');
}
