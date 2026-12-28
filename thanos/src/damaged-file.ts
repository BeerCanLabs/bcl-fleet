// A record on disk that is not valid JSON. The Product Portal reads its own files with this too (portal/src/kept-file.ts).
import { basename } from 'node:path';

/** From the first folder the fleet makes itself, so the path before it is never told. Any other file by its own name. */
function shownName(file: string): string {
  return /(?:^|\/)((?:map-(?:locks|revisions|comments|progress)|environments|cicd|tessa)\/(?!.*\/(?:map-(?:locks|revisions|comments|progress)|environments|cicd|tessa)\/).+)$/.exec(file)?.[1] ?? basename(file);
}

/**
 * It says which file, never what is in it: the JSON parser's own message quotes the text, and that would reach whoever
 * asked (docs/guided-setup.md, "A damaged file is named, never quoted").
 */
export class DamagedFileError extends Error {
  readonly code = 'data_file_damaged';
  readonly errors: string[];
  constructor(file: string) {
    const message = `the file ${shownName(file)} is damaged: it is not valid JSON. It was left as it is. Correct it or restore it from a backup, then try again.`;
    super(message);
    this.errors = [message];
  }
}

export function parseDataFile(text: string, file: string): unknown {
  try { return JSON.parse(text); } catch { throw new DamagedFileError(file); }
}
