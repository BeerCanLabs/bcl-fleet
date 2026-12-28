// JSON files in the portal data folder that keep state across a portal restart
// (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { writeDataFileSync } from './data-folder-write.ts';

/** The folders in the data folder with one file for each product. Only these are named with the file. */
const PRODUCT_FOLDERS = /^map-(?:locks|revisions|comments|progress)$/;

/**
 * A file in the data folder that is not valid JSON. It says which file, never what is in it: the JSON parser's own message
 * quotes the text, and that would reach whoever asked (docs/guided-setup.md, "A damaged file is named, never quoted").
 */
export class DamagedFileError extends Error {
  readonly code = 'data_file_damaged';
  readonly errors: string[];
  constructor(file: string) {
    const folder = basename(dirname(file));
    const message = `the file ${PRODUCT_FOLDERS.test(folder) ? folder + '/' : ''}${basename(file)} in the portal's data folder is damaged: it is not valid JSON. It was left as it is. Correct it or restore it from a backup, then try again.`;
    super(message);
    this.errors = [message];
  }
}

/** The JSON in a file of the data folder. */
export function parseDataFile(text: string, file: string): unknown {
  try { return JSON.parse(text); } catch { throw new DamagedFileError(file); }
}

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
