// Answers from the factory that several setup pages need, and how long a page waits for them
// (docs/guided-setup.md, "Setup pages answer within one time limit").

/** How long one request waits, over everything it asks. What has not answered by then is reported as not answered. */
export class Deadline {
  private readonly at: number;
  constructor(ms: number) { this.at = performance.now() + ms; }

  get passed(): boolean { return performance.now() >= this.at; }

  /** What `work` answers, or `late` when it takes too long. The work itself goes on. */
  async within<T>(work: Promise<T>, late: T): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(late), Math.max(0, this.at - performance.now())); })]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** How long an answer is used again. */
export const SHARED_READ_MS = 10_000;
/** How long an answer that came after its page had given up is kept for the next try. */
const UNSEEN_READ_MS = 60_000;

interface Entry { answer: Promise<unknown>; settledAt?: number; seen: boolean }

/**
 * Reads that are asked once for everyone who needs them at about the same time. Keys start with the session they were
 * read for, so an answer is never shown to anyone else.
 */
export class SharedReads {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) { this.now = now; }

  /** `keep` says whether an answer may be used again; a refusal or no answer is not. */
  async get<T>(key: string, read: () => Promise<T>, keep: (answer: T) => boolean, deadline?: Deadline): Promise<T | null> {
    let entry = this.entries.get(key);
    if (entry && this.expired(entry)) { this.entries.delete(key); entry = undefined; }
    if (!entry) {
      if (deadline?.passed) return null; // nothing new is asked for a page that has given up
      const mine: Entry = { answer: Promise.resolve(), seen: false };
      const drop = () => { if (this.entries.get(key) === mine) this.entries.delete(key); };
      mine.answer = read().then((answer) => {
        mine.settledAt = this.now();
        if (!keep(answer)) drop();
        return answer;
      }, (err) => { drop(); throw err; });
      if (this.entries.size > 500) this.prune();
      this.entries.set(key, mine);
      entry = mine;
    }
    const mine = entry;
    const answer = (mine.answer as Promise<T>).then((value) => { if (!deadline?.passed) mine.seen = true; return value; });
    return deadline ? deadline.within<T | null>(answer, null) : answer;
  }

  /** Someone asked to check again: answers already shown are read again. Reads still going, or just finished, count. */
  refresh(prefix: string): void {
    for (const [key, e] of this.entries) if (key.startsWith(prefix) && e.settledAt !== undefined && e.seen) this.entries.delete(key);
  }

  /** Something was changed: nothing read before it counts. */
  forget(prefix: string): void {
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key);
  }

  private expired(e: Entry): boolean {
    return e.settledAt !== undefined && this.now() - e.settledAt >= (e.seen ? SHARED_READ_MS : UNSEEN_READ_MS);
  }

  private prune(): void {
    for (const [key, e] of this.entries) if (this.expired(e)) this.entries.delete(key);
  }
}
