// What a person told their own AI to approve (docs/portal-sign-in.md, "An AI gives an approval only when told to"). One
// line is written before the approval is carried out and one after it, so that nothing is approved without a record. Lines
// are only ever added.

import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AiApproval {
  id: string;
  at: string;
  /** The person whose approval it is. */
  person: string;
  /** What their AI called itself. */
  ai: string;
  /** What was approved, in the portal's words, from the call itself. Missing in records from before it was written. */
  what?: string;
  /** What the person told it to approve, as the AI wrote it down. */
  told: string;
  /** The call it made. */
  call: string;
  product?: string;
  /** What the portal answered. Missing: the portal stopped before the answer was known. */
  status?: number;
}

/** Adds one line to a file of records, and is done only when it is on the disk. */
export function appendRecord(file: string, line: object): void {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, 'a', 0o600);
  try {
    // A new line first, so a line that was cut off never swallows this one.
    writeSync(fd, `\n${JSON.stringify(line)}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export class AiRecords {
  private readonly file: string | undefined;
  private readonly all = new Map<string, AiApproval>();

  constructor(opts: { dataDir?: string } = {}) {
    this.file = opts.dataDir ? join(opts.dataDir, 'ai-approvals.jsonl') : undefined;
    if (!this.file || !existsSync(this.file)) return;
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      let e: Partial<AiApproval>;
      // A line that was cut off by a stop is not a record. It stays in the file.
      try { e = JSON.parse(line) as Partial<AiApproval>; } catch { continue; }
      if (!e || typeof e.id !== 'string') continue;
      const had = this.all.get(e.id);
      if (had || typeof e.person === 'string') this.all.set(e.id, { ...had, ...e } as AiApproval);
    }
  }

  private add(line: object): void { if (this.file) appendRecord(this.file, line); }

  /** Throws when it cannot be written; then the approval must not be carried out. */
  begin(entry: Omit<AiApproval, 'id' | 'at' | 'status'>): string {
    const made: AiApproval = { id: randomUUID(), at: new Date().toISOString(), ...entry };
    this.add(made);
    this.all.set(made.id, made);
    return made.id;
  }

  finish(id: string, status: number): void {
    const e = this.all.get(id);
    if (!e) return;
    e.status = status;
    this.add({ id, status });
  }

  /** What became of it, for people. */
  static outcome(e: Pick<AiApproval, 'status'>): string {
    const s = e.status;
    return s === undefined ? 'It is not known whether it was carried out.' : s === 207 ? 'Done in part. Your AI was told what is missing.' : s < 400 ? 'Done.'
      : s < 500 ? 'Refused: it was not carried out.' : 'It did not work. Part of it may have been done.';
  }

  /** The newest first. */
  list(which: (e: AiApproval) => boolean): AiApproval[] {
    return [...this.all.values()].filter(which).reverse();
  }
}
