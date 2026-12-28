// The stories Flo has started for each product, so two wakes of Flo at the same moment never start more stories than
// `stories.max_parallel` allows (process/workflow.md, step 7). Kept in memory, or in <dataDir>/stories.json so a portal
// restart keeps them. GitHub stays the record of the work itself; this only says which stories have a place.

import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { KeptFileError, readKeptJson } from '../kept-file.ts';
import { planStories, type PlannedStory, type StoryPlan } from './plan.ts';

export interface StoryRecord {
  story: string;
  /** The phase issue's number. */
  phase: number;
  /**
   * `stopped`: a budget was spent; it goes on when the product owner raises the cap. `released`: it gave its place back
   * and may start again.
   */
  state: 'running' | 'stopped' | 'released' | 'done';
  /** The review round it is in. A story that starts again counts on. Absent before rounds were counted: 1. */
  round?: number;
  /** The pull request head the last send-back was about, so one send-back counts once. */
  sentBackHead?: string;
  /** Why it stopped. */
  reason?: string;
  startedAt: string;
  updatedAt: string;
  /** When Flo was last asked to check on it. */
  checkedAt?: string;
}

export const roundOf = (s: StoryRecord): number => s.round ?? 1;

function ended({ reason: _reason, ...story }: StoryRecord, state: 'done' | 'released', at: string): StoryRecord {
  return { ...story, state, updatedAt: at };
}

export interface NextStories extends StoryPlan {
  running: string[];
  /** Those in `running` that Flo checks now. Only one caller is given a story, until the time has passed again. */
  check: string[];
  /** Those in `start` that had stopped for a budget and go on with their pull request. */
  resumed: string[];
}

export interface NextRound {
  /** True: send the story back to Cody for `round`. False: it stopped, for `reason`. */
  go: boolean;
  round: number;
  reason?: string;
}

type Products = Map<string, Map<string, StoryRecord>>;

export class StoryBoard {
  private products: Products = new Map();
  private readonly changes = new ChangeQueue();
  private readonly now: () => string;

  constructor(opts: { now?: () => string } = {}) {
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  list(productId: string): StoryRecord[] {
    return structuredClone([...(this.products.get(productId)?.values() ?? [])]);
  }

  /** The phase of the story started last, or null when none was. */
  currentPhase(productId: string): number | null {
    const latest = [...(this.products.get(productId)?.values() ?? [])].reduce<StoryRecord | null>((a, b) => (!a || b.startedAt >= a.startedAt ? b : a), null);
    return latest?.phase ?? null;
  }

  /**
   * Gives each story that may start its place, and says why the others wait. `finished`: stories known to be done.
   * `hold`: why no story may start now. `holdStopped`: why one stopped story may not go on. A story of this phase that
   * stopped is offered again first, whether it is listed or not.
   */
  next(productId: string, input: {
    phase: number; stories: PlannedStory[]; finished: string[]; limit: number; checkAfterMinutes: number;
    hold?: () => string | null; holdStopped?: (s: StoryRecord) => string | null;
  }): Promise<NextStories> {
    return this.change(productId, (stories, at) => {
      for (const story of input.finished) {
        const known = stories.get(story);
        if (known?.state !== 'done') stories.set(story, ended(known ?? { story, phase: input.phase, state: 'done', startedAt: at, updatedAt: at }, 'done', at));
      }
      const inState = (state: StoryRecord['state']) => new Set([...stories.values()].filter((s) => s.state === state).map((s) => s.story));
      const running = inState('running');
      const listed = new Set(input.stories.map((s) => s.story));
      const stopped = [...stories.values()].filter((s) => s.state === 'stopped' && (s.phase === input.phase || listed.has(s.story)));
      const isStopped = new Set(stopped.map((s) => s.story));
      const hold = input.hold?.() ?? null;
      const held = stopped.map((s) => ({ story: s.story, reason: hold ?? input.holdStopped?.(s) ?? null }));
      // Starting over does not get a story past the cap that its last review round reached.
      const overspent = input.stories.flatMap(({ story }) => {
        const was = stories.get(story);
        const reason = was?.state === 'released' ? input.holdStopped?.(was) : null;
        return reason ? [{ story, reason }] : [];
      });
      const plan = planStories({
        // A stopped story started before, so what it needed was done then.
        stories: [
          ...held.filter((s) => s.reason === null).map((s) => ({ story: s.story, dependsOn: [] })),
          ...input.stories.filter((s) => !isStopped.has(s.story) && !overspent.some((o) => o.story === s.story)),
        ],
        done: inState('done'), running, limit: input.limit, hold,
      });
      for (const story of plan.start) {
        const was = stories.get(story);
        stories.set(story, { story, phase: input.phase, state: 'running', round: was ? roundOf(was) + 1 : 1, startedAt: at, updatedAt: at });
      }
      const due = Date.parse(at) - input.checkAfterMinutes * 60_000;
      const check = [...running].filter((story) => Date.parse(stories.get(story)!.checkedAt ?? stories.get(story)!.startedAt) <= due);
      for (const story of check) stories.set(story, { ...stories.get(story)!, checkedAt: at });
      return {
        ...plan, running: [...running], check, resumed: plan.start.filter((s) => isStopped.has(s)),
        waiting: [...held.flatMap((s) => (s.reason === null ? [] : [{ story: s.story, reason: s.reason }])), ...overspent, ...plan.waiting],
      };
    });
  }

  /**
   * A pull request of the story was sent back: its review round is over. It goes on to the next round, or stops when
   * `hold` gives a reason. The same head asked again gets the same answer. Null: the story is not in progress.
   */
  nextRound(productId: string, story: string, head: string, hold: (s: StoryRecord) => string | null): Promise<NextRound | null> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (!known || (known.state !== 'running' && known.state !== 'stopped')) return null;
      const round = roundOf(known);
      if (known.state === 'stopped') return { go: false, round, reason: known.reason! };
      if (known.sentBackHead === head) return { go: true, round };
      const reason = hold(known);
      if (reason) stories.set(story, { ...known, state: 'stopped', reason, sentBackHead: head, updatedAt: at });
      else stories.set(story, { ...known, round: round + 1, sentBackHead: head, updatedAt: at });
      return reason ? { go: false, round, reason } : { go: true, round: round + 1 };
    });
  }

  /** `done`: its place is free and stories that need it may start. `released`: its place is free and it may start again, also when asked twice. */
  finish(productId: string, story: string, outcome: 'done' | 'released'): Promise<boolean> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (!known) return outcome === 'released';
      // A story that stopped for a budget has no place to give back, and stays stopped until the cap is raised.
      if (known.state === 'stopped' && outcome === 'released') return true;
      if (known.state !== outcome) stories.set(story, ended(known, outcome, at));
      return true;
    });
  }

  /** A person gives back the place of a story in progress. A story that is done stays done. */
  release(productId: string, story: string): Promise<boolean> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (known?.state === 'running') stories.set(story, ended(known, 'released', at));
      return known?.state !== 'done';
    });
  }

  /** One change at a time. It counts only once it is saved, so a failed write changes nothing. */
  private change<T>(productId: string, work: (stories: Map<string, StoryRecord>, at: string) => T): Promise<T> {
    return this.changes.run(async () => {
      const before = this.products.get(productId) ?? new Map<string, StoryRecord>();
      const stories = new Map(before);
      const result = work(stories, this.now());
      const same = stories.size === before.size && [...stories].every(([id, record]) => before.get(id) === record);
      if (!same) {
        const products = new Map(this.products).set(productId, stories);
        await this.save(products);
        this.products = products;
      }
      return result;
    });
  }

  protected load(products: Products): void { this.products = products; }
  protected async save(_products: Products): Promise<void> { /* in memory only */ }
}

const isRecord = (v: unknown): v is StoryRecord => {
  const r = v as StoryRecord | null;
  return Boolean(r) && typeof r === 'object' && typeof r!.story === 'string' && Number.isInteger(r!.phase)
    && ['running', 'stopped', 'released', 'done'].includes(r!.state) && (r!.round === undefined || Number.isInteger(r!.round)) && typeof r!.startedAt === 'string' && typeof r!.updatedAt === 'string';
};

/** Stories kept in <dataDir>/stories.json. A file the portal cannot read stops the start and is left unchanged. */
export class FileStoryBoard extends StoryBoard {
  private readonly file: string;

  constructor(dir: string, opts: { now?: () => string } = {}) {
    super(opts);
    this.file = join(dir, 'stories.json');
    const kept = readKeptJson(this.file);
    if (kept === undefined) return;
    const products = (kept as { products?: unknown } | null)?.products;
    if (!products || typeof products !== 'object' || Array.isArray(products)) throw new KeptFileError(this.file + ' does not hold a products object');
    const loaded: Products = new Map();
    for (const [productId, list] of Object.entries(products)) {
      if (!Array.isArray(list) || !list.every(isRecord)) throw new KeptFileError(this.file + ' holds an entry for ' + productId + ' that is not a list of stories');
      loaded.set(productId, new Map(list.map((r) => [r.story, r])));
    }
    this.load(loaded);
  }

  protected override async save(products: Products): Promise<void> {
    const out = Object.fromEntries([...products].map(([id, stories]) => [id, [...stories.values()]]));
    await writeDataFile(this.file, JSON.stringify({ products: out }, null, 2) + '\n');
  }
}
