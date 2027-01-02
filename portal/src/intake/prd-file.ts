// A PRD sent as a file: Word, PowerPoint, PDF, Markdown or plain text. It is turned into text here, and from then on it is
// the same as a PRD that was pasted (docs/archie-intent-map.md, "1. Submitting a PRD starts Archie in the factory").
//
// The file is untrusted. Word, PowerPoint and PDF files are read by a program of their own for each file (read-office.py,
// read-pdf.mjs), which gets the file on its standard input, none of the portal's settings, and a limit on its time and
// memory. Nothing of the file is written to a disk, and nothing it links to is opened.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IntakeError, MAX_PRD_CHARS } from './store.ts';

/** The largest file. */
export const MAX_PRD_FILE_BYTES = 10 * 1024 * 1024;
/** The largest request with one: base64 is a third larger than the file, and may have line ends in it. */
export const MAX_PRD_BODY_BYTES = 15_000_000;

export type PrdFileKind = 'docx' | 'pptx' | 'pdf' | 'md' | 'txt';
type PackedKind = 'docx' | 'pptx' | 'pdf';
const KIND_NAMES: Record<PrdFileKind, string> = { docx: 'Word', pptx: 'PowerPoint', pdf: 'PDF', md: 'Markdown', txt: 'text' };
export const PRD_FILE_ACCEPT = Object.keys(KIND_NAMES).map((k) => `.${k}`).join(',');
const PASTE = 'or paste the text instead';

/** Kept with the session: where the PRD's text came from, and what was not read. */
export interface PrdFileNote {
  name: string;
  kind: PrdFileKind;
  /** How much text was read. */
  characters: number;
  words: number;
  /** In plain words, for the person. */
  notes: string[];
}

/** Why a file was not taken, and what to do. Nothing of it was sent to Archie. */
export class PrdFileError extends IntakeError {
  readonly status: number;
  /** In how many seconds to send it again, when that is known. */
  readonly retryAfter: number | undefined;
  constructor(code: string, message: string, status = 400, retryAfter?: number) {
    super(code, [message]);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export const fileTooLarge = (): PrdFileError =>
  new PrdFileError('prd_file_too_large', `The file is larger than 10 MB, so it was not read. Make the pictures in it smaller or leave them out, ${PASTE}.`, 413);

const startsWith = (b: Buffer, ...signature: number[]): boolean => signature.every((v, i) => b[i] === v);

/** What the bytes are, whatever the name says. */
function looksLike(b: Buffer): 'zip' | 'pdf' | 'old' | 'locked' | 'other' | 'text' {
  if (startsWith(b, 0x50, 0x4b, 0x03, 0x04)) return 'zip';
  if (b.subarray(0, 1024).includes('%PDF-')) return 'pdf';
  // An old Office file. A new one with a password is packed in the same way, and says so in its table of contents.
  if (startsWith(b, 0xd0, 0xcf, 0x11, 0xe0)) return b.includes(Buffer.from('EncryptedPackage', 'utf16le')) ? 'locked' : 'old';
  if (startsWith(b, 0xff, 0xfe) || startsWith(b, 0xfe, 0xff)) return 'text';
  return b.includes(0) ? 'other' : 'text';
}

const REFUSED: Record<string, (kind: PrdFileKind) => [code: string, message: string, status?: number]> = {
  locked: () => ['prd_file_locked', `The file is protected with a password, so the portal cannot read it. Save a copy without the password and send that, ${PASTE}.`],
  damaged: (k) => ['prd_file_damaged', `The file is damaged or is no real ${KIND_NAMES[k]} file, so none of it was sent. Open it, save it again as .${k} and send that, ${PASTE}.`],
  type: (k) => ['prd_file_type', `The file is named .${k}, but it is no ${KIND_NAMES[k]} file. Save it as .${k} and send that, ${PASTE}.`],
  macros: (k) => ['prd_file_type', `The file holds macros. Save it as .${k}, without macros, and send that, ${PASTE}.`],
  bomb: () => ['prd_file_damaged', `Unpacked, the file is far larger than a PRD can be, so it was not read. Save it again without what is not part of the PRD, ${PASTE}.`],
  long: () => ['prd_file_too_long', `The file holds more than ${MAX_PRD_CHARS.toLocaleString('en-US')} characters of text, which is more than a PRD may have, so none of it was sent. Send a shorter one, for example a part of it.`],
  heavy: () => ['prd_file_too_slow', `The file takes too much time or memory to read, so none of it was sent. Save it again without what is not part of the PRD, ${PASTE}.`],
  letters: () => ['prd_file_no_text', `The letters in this PDF cannot be read: its fonts do not say what they are. Send the document it was made from, such as the .docx, ${PASTE}.`],
  empty: (k) => ['prd_file_no_text', k === 'pdf' ? `There is no text in this PDF that can be read. It is probably a scan, which is a picture of the text. Send the document it was made from, such as the .docx, ${PASTE}.`
    : `There is no text in the file that can be read${k === 'docx' || k === 'pptx' ? '. Text in a picture is not read' : ''}. Send another file, ${PASTE}.`],
  busy: () => ['prd_file_busy', 'The portal is reading other files just now, so this one was not read. Try again in a minute.', 503],
  own: () => ['prd_file_busy', 'The portal is still reading another file that you sent, so this one was not read. Try again in a minute.', 503],
  missing: () => ['prd_file_unreadable', 'This portal cannot read such files now. Paste the text instead, and tell a fleet admin.', 503],
};
const refuse = (why: string, kind: PrdFileKind): PrdFileError => new PrdFileError(...(REFUSED[why] ?? REFUSED.damaged!)(kind));

/** What a reader answers. */
interface Read { text: string; unread: Record<string, unknown> }

const count = (n: unknown, one: string): string => `${Number(n)} ${one}${Number(n) === 1 ? '' : 's'}`;
const wasNot = (n: unknown): string => `${Number(n) === 1 ? 'was' : 'were'} not read`;

/** What was seen and not read, in plain words. */
function notesOf(kind: PrdFileKind, u: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = ([[u.pictures, 'picture'], [u.charts, 'chart'], [u.diagrams, 'diagram']] as Array<[number | undefined, string]>).filter(([n]) => n);
  if (seen.length) {
    const all = seen.map(([n, what]) => count(n, what)), several = seen.length > 1 || seen[0]![0] !== 1;
    out.push(`The file has ${all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all[0]}, which ${wasNot(several ? 2 : 1)}. If Archie needs what ${several ? 'they show' : 'it shows'}, write it in the PRD.`);
  }
  if (u.embedded) out.push(`${count(u.embedded, 'document')} inside the file ${wasNot(u.embedded)}.`);
  if (u.comments) out.push(`${count(u.comments, 'comment')} in the margin ${wasNot(u.comments)}.`);
  if (u.headers) out.push('The header and footer of the pages were not read.');
  if (u.footers) out.push('The header, footer and date at the edge of the slides were not read.');
  if (u.contents) out.push('The table of contents was not read. It only lists the headings.');
  if (u.unfilled) out.push(`${count(u.unfilled, 'field')} of the template ${Number(u.unfilled) === 1 ? 'is' : 'are'} not filled in, so there is nothing to read in ${Number(u.unfilled) === 1 ? 'it' : 'them'}.`);
  if (u.signs) out.push(`${count(u.signs, 'sign')} could not be read, because only ${Number(u.signs) === 1 ? 'its font says what it is' : 'their fonts say what they are'}. Each is marked with \ufffd in the text.`);
  if (u.equations) out.push('Equations were written on one line, such as (a + b)/2. Check that they still say the same.');
  if (u.hidden) out.push('Hidden text was not read.');
  if (u.changes) out.push('The file has tracked changes. It was read as if they were all accepted.');
  if (u.struck) out.push(`${count(u.struck, 'mark')} in the PDF ${Number(u.struck) === 1 ? 'strikes' : 'strike'} out text. That text was read like any other.`);
  if (u.marksUnknown) out.push('It could not be found out whether all pages of the PDF have comments or text that was added to them. What they have was not read.');
  if (u.fields) out.push('What was filled in on the form in this PDF was not read.');
  if (Array.isArray(u.pages)) {
    const pages = u.pages as number[];
    out.push(`There is no text that can be read on page${pages.length === 1 ? '' : 's'} ${pages.slice(0, 20).join(', ')}${pages.length > 20 ? ` and ${pages.length - 20} more` : ''}. ${pages.length === 1 ? 'It' : 'They'} may be scanned.`);
  }
  if (kind === 'pdf') out.push('A PDF does not say what is a heading or a table, so that was worked out from how it looks. A raised or lowered number, such as in 10\u2076, is not marked as one. Charts that are drawn in it are not read. A .docx is read more exactly.');
  return out;
}

export interface PrdFileReaderOptions {
  /** The program and its arguments for a kind, before the number of characters. */
  command?: (kind: PackedKind) => string[];
  timeoutMs?: number;
  /** The most memory of a reader, in KB. */
  memoryKb?: number;
  /** How many files are read at the same time, how many may wait, and for how long. */
  atOnce?: number;
  maxWaiting?: number;
  waitMs?: number;
  /** Where the operator is told that a reader cannot run. */
  log?: (line: string) => void;
}

/** Who sent a file. One person has one file read at a time, and the time it may take is counted before it is read. */
export interface PrdFileSender {
  id: string;
  /** Throws when the person has used up their reading time. */
  take?: (seconds: number) => void;
  giveBack?: (seconds: number) => void;
}

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const OFFICE = here('./read-office.py'), PDF = here('./read-pdf.mjs');
/**
 * The PDF reader may read itself and PDF.js and no other file, write none, and start no other program. Its network is not cut:
 * Node 22 has no switch for that, and in a container the portal's user may normally not make a network of its own for it. What
 * keeps a file from using the network is that the readers never open an address. The same is so for the Python reader.
 */
const commandOf = (kind: PackedKind): string[] => (kind === 'pdf'
  ? [process.execPath, '--permission', `--allow-fs-read=${PDF}`, `--allow-fs-read=${here('../../node_modules/pdfjs-dist')}/*`, '--max-old-space-size=384', PDF]
  : ['python3', '-I', '-B', OFFICE, kind]);
/** Sets what the program may use, then becomes it. A system that does not know one of the limits goes on without it. */
const LIMITED = 'ulimit -c 0; ulimit -f 0; ulimit -t "$1"; ulimit -d "$2"; shift 2; exec "$@"';
/** What a reader says when a part of it is not there or may not be read. A file cannot cause it: the readers answer for every fault of one. */
const NOT_THERE = /^.*(?:can't open file|ModuleNotFoundError|ImportError|ERR_MODULE_NOT_FOUND|Cannot find (?:module|package)|ERR_ACCESS_DENIED).*$/m;

export class PrdFileReader {
  private reading = 0;
  private readonly waiting: Array<() => void> = [];
  /** Who has a file here now, read or waiting. */
  private readonly senders = new Set<string>();
  private readonly o: Required<PrdFileReaderOptions>;

  constructor(opts: PrdFileReaderOptions = {}) {
    this.o = { command: commandOf, timeoutMs: 20_000, memoryKb: 512_000, atOnce: 2, maxWaiting: 10, waitMs: 20_000, log: (line) => console.error(line), ...opts };
  }

  /** The text of a file, or a PrdFileError that says why not. */
  async read(file: { name: string; bytes: Buffer }, sender?: PrdFileSender): Promise<{ text: string; note: PrdFileNote }> {
    // Only ever shown: the name is no path here.
    const name = (file.name.split(/[\\/]/).at(-1) ?? '').replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(-150) || 'file';
    const bytes = file.bytes;
    if (bytes.length > MAX_PRD_FILE_BYTES) throw fileTooLarge();
    const kind = this.kindOf(/\.([a-z0-9]{1,10})$/i.exec(name)?.[1]?.toLowerCase() ?? '', bytes);
    const { text, unread } = kind === 'md' || kind === 'txt' ? { text: plainText(bytes, kind), unread: {} } : await this.alone(kind, bytes, sender);
    // Signs that only steer a screen have no place in text that Archie reads.
    const clean = text.replace(/\r\n?/g, '\n').replace(/(?![\n\t])[\p{Cc}\p{Cs}]/gu, '').trim();
    if (!/[\p{L}\p{N}]/u.test(clean)) throw refuse('empty', kind);
    if (clean.length > MAX_PRD_CHARS) throw refuse('long', kind);
    return { text: clean, note: { name, kind, characters: clean.length, words: clean.match(/[\p{L}\p{N}]+(?:['’.-][\p{L}\p{N}]+)*/gu)?.length ?? 0, notes: notesOf(kind, unread) } };
  }

  private kindOf(ending: string, bytes: Buffer): PrdFileKind {
    const wrong = (message: string, code = 'prd_file_type') => new PrdFileError(code, message);
    if (!bytes.length) throw wrong(`The file is empty. Send another one, ${PASTE}.`, 'prd_file_no_text');
    const found = looksLike(bytes);
    const kind = ending === 'markdown' ? 'md' : ending;
    if (found === 'locked') throw refuse('locked', 'docx');
    if (found === 'old' || kind === 'doc' || kind === 'ppt') {
      const now = kind === 'ppt' || kind === 'pptx' ? '.pptx in PowerPoint' : kind === 'doc' || kind === 'docx' ? '.docx in Word' : '.docx or .pptx';
      throw wrong(`This is a file of the old kind (.doc or .ppt), which the portal does not read. Save it as ${now} and send that, ${PASTE}.`, 'prd_file_old_format');
    }
    if (!Object.hasOwn(KIND_NAMES, kind)) throw wrong(`The portal reads .docx, .pptx, .pdf, .md and .txt files, and this is ${kind ? `a .${kind} file` : 'a file without such an ending'}. Save it as one of those, ${PASTE}.`);
    const k = kind as PrdFileKind, want = { docx: 'zip', pptx: 'zip', pdf: 'pdf', md: 'text', txt: 'text' }[k];
    if (found === want) return k;
    if (found === 'zip' || found === 'pdf') throw wrong(`The file is named .${k}, but it is ${found === 'pdf' ? 'a PDF' : 'another kind of file, such as Word or PowerPoint'}. Give it its right ending and send it again, ${PASTE}.`);
    throw refuse(want === 'text' ? 'type' : 'damaged', k);
  }

  /** One file at a time for a person, so that nobody fills all the places. */
  private async alone(kind: PackedKind, bytes: Buffer, sender?: PrdFileSender): Promise<Read> {
    if (!sender) return this.inTurn(kind, bytes, () => {});
    if (this.senders.has(sender.id)) throw refuse('own', kind);
    // The longest it can take is counted first, and what it did not take is given back. Waiting for a turn is not counted.
    const most = this.o.timeoutMs / 1000;
    sender.take?.(most);
    this.senders.add(sender.id);
    let took = 0;
    try {
      return await this.inTurn(kind, bytes, (seconds) => { took = seconds; });
    } finally {
      this.senders.delete(sender.id);
      sender.giveBack?.(Math.max(0, most - took));
    }
  }

  private async inTurn(kind: PackedKind, bytes: Buffer, took: (seconds: number) => void): Promise<Read> {
    if (this.reading < this.o.atOnce) this.reading++;
    else await this.turn(kind);
    const started = performance.now();
    try {
      return await this.run(kind, bytes);
    } finally {
      took((performance.now() - started) / 1000);
      const next = this.waiting.shift();
      if (next) next();
      else this.reading--;
    }
  }

  private turn(kind: PrdFileKind): Promise<void> {
    if (this.waiting.length >= this.o.maxWaiting) return Promise.reject(refuse('busy', kind));
    return new Promise((resolve, reject) => {
      const go = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(go), 1);
        reject(refuse('busy', kind));
      }, this.o.waitMs);
      this.waiting.push(go);
    });
  }

  private run(kind: PackedKind, bytes: Buffer): Promise<Read> {
    return new Promise((resolve, reject) => {
      const limits = [String(Math.ceil(this.o.timeoutMs / 1000)), String(this.o.memoryKb)];
      const child = execFile('/bin/sh', ['-c', LIMITED, 'sh', ...limits, ...this.o.command(kind), String(MAX_PRD_CHARS)], {
        timeout: this.o.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 20_000_000, encoding: 'utf8',
        // None of the portal's settings, which hold secrets.
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
      }, (err, stdout, stderr) => {
        if (err) {
          // 126 and 127: the program may not run or is not there. A word as the code: not even the shell could be started.
          const code = err.code as unknown, why = NOT_THERE.test(stderr) ? (/^\w*Error\b.*$/m.exec(stderr) ?? NOT_THERE.exec(stderr))![0].trim() : undefined;
          const ours = why !== undefined || code === 126 || code === 127 || (typeof code === 'string' && code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
          // Any other end without an answer is one of the limits.
          if (!ours) return reject(refuse('heavy', kind));
          this.o.log(`The portal cannot read .${kind} files: its reader did not start (${String(code)}). ${(why ?? stderr.trim().split('\n').at(-1) ?? '').slice(0, 300)}`.trim());
          return reject(refuse('missing', kind));
        }
        try {
          const out = JSON.parse(stdout) as Partial<Read> & { refused?: string };
          if (out.refused) return reject(refuse(out.refused, kind));
          if (typeof out.text !== 'string') throw new Error('no text');
          resolve({ text: out.text, unread: out.unread ?? {} });
        } catch {
          reject(refuse('damaged', kind));
        }
      });
      // A reader that stops early closes its input; its answer says why.
      child.stdin?.on('error', () => {});
      child.stdin?.end(bytes);
    });
  }
}

/** UTF-8, or UTF-16 as Windows writes it with a mark at the start. Anything else would come out with wrong letters. */
function plainText(bytes: Buffer, kind: PrdFileKind): string {
  const encoding = startsWith(bytes, 0xff, 0xfe) ? 'utf-16le' : startsWith(bytes, 0xfe, 0xff) ? 'utf-16be' : 'utf-8';
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new PrdFileError('prd_file_type', `The letters in this .${kind} file are not stored as UTF-8. Save it again and choose the encoding UTF-8, ${PASTE}.`);
  }
}

export const prdFiles = new PrdFileReader();

/** The file in a JSON body: {"name", "contentBase64"}. */
export function fileInJson(value: unknown): { name: string; bytes: Buffer } {
  const v = (value ?? {}) as { name?: unknown; contentBase64?: unknown };
  const coded = typeof v.contentBase64 === 'string' ? v.contentBase64.replace(/\s+/g, '') : '';
  if (typeof v.name !== 'string' || !v.name.trim() || !coded || coded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(coded)) {
    throw new PrdFileError('prd_file_invalid', 'A file is {"name": "prd.docx", "contentBase64": "<the whole file in base64>"}, and this one is not.');
  }
  return { name: v.name, bytes: Buffer.from(coded, 'base64') };
}

/** What was read of a file, for the person. */
export function fileSummary(note: PrdFileNote): string {
  const n = (x: number): string => x.toLocaleString('en-US');
  return `${n(note.words)} word${note.words === 1 ? '' : 's'} (${n(note.characters)} characters) were read from ${note.name}, a ${KIND_NAMES[note.kind]} file.`;
}
