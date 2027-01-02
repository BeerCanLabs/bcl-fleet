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
  /** Cody was woken a second time for that head, because his first run left nothing. It happens once. */
  rewoken?: true;
  /** Why it stopped. */
  reason?: string;
  startedAt: string;
  /** When it first started, once it started again. */
  firstStartedAt?: string;
  updatedAt: string;
  /** When it last came further: its first start, a new commit that was looked at, or its end. Starting it again is not that. Absent on records from before. */
  movedAt?: string;
  /** When Flo was last asked to check on it. */
  checkedAt?: string;
  /** The last run of Cody that Flo reported as ended, so one ended run is checked once. */
  endedRun?: string;
  /** Its run of Cody was lost once and started again. */
  retried?: boolean;
}

/** When it last came further. A record from before this was kept knows only its first start and its end. */
export const movedAt = (s: StoryRecord): string => s.movedAt ?? (s.state === 'done' ? s.updatedAt : s.firstStartedAt ?? s.startedAt);

export const roundOf = (s: StoryRecord): number => s.round ?? 1;

function ended({ reason: _reason, ...story }: StoryRecord, state: 'done' | 'released', at: string): StoryRecord {
  return { ...story, state, updatedAt: at, ...(state === 'done' ? { movedAt: at } : {}) };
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
  /** This head was sent back before, and Cody was to be woken then. */
  again?: true;
}

/** Why a second send-back of the same head wakes nobody. */
export const ALREADY_SENT_BACK = 'this commit was sent back already, and Cody was to be woken for it then; what was found since is on the pull request';
/** Why there is no third wake for one head. */
export const WOKEN_TWICE = 'Cody was woken twice for this commit and left no new one';

type Products = Map<string, Map<string, StoryRecord>>;
type SmallWork = Map<string, Record<string, { head: string; rewoken?: true }>>;

export class StoryBoard {
  private products: Products = new Map();
  /** The phases that are over, for each product. */
  private closed = new Map<string, number[]>();
  /** The head of each small-work pull request that was sent back last, by story, for each product. */
  private small: SmallWork = new Map();
  private readonly changes = new ChangeQueue();
  private readonly now: () => string;

  constructor(opts: { now?: () => string } = {}) {
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  list(productId: string): StoryRecord[] {
    return structuredClone([...(this.products.get(productId)?.values() ?? [])]);
  }

  /** The phase in progress: that of the story started last, or null when none was or that phase is closed. */
  currentPhase(productId: string): number | null {
    const latest = [...(this.products.get(productId)?.values() ?? [])].reduce<StoryRecord | null>((a, b) => (!a || b.startedAt >= a.startedAt ? b : a), null);
    return latest && !this.closed.get(productId)?.includes(latest.phase) ? latest.phase : null;
  }

  /** The phase is over. Answers the stories that are still in progress in it, which keep it open; none: it is closed. */
  closePhase(productId: string, phase: number): Promise<string[]> {
    return this.changes.run(async () => {
      const going = this.list(productId).filter((s) => s.phase === phase && s.state === 'running').map((s) => s.story);
      if (!going.length) await this.setClosed(productId, [...(this.closed.get(productId) ?? []).filter((p) => p !== phase), phase]);
      return going;
    });
  }

  private async setClosed(productId: string, phases: number[]): Promise<void> {
    if (JSON.stringify(this.closed.get(productId) ?? []) === JSON.stringify(phases)) return;
    const closed = new Map(this.closed).set(productId, phases);
    await this.save(this.products, closed, this.small);
    this.closed = closed;
  }

  /**
   * Gives each story that may start its place, and says why the others wait. `finished`: stories known to be done.
   * `hold`: why no story may start now. `holdStopped`: why one stopped story may not go on. A story of this phase that
   * stopped is offered again first, whether it is listed or not.
   */
  next(productId: string, input: {
    phase: number; stories: PlannedStory[]; finished: string[]; limit: number; checkAfterMinutes: number; ended?: { story: string; run: string };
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
        stories.set(story, { story, phase: input.phase, state: 'running', round: was ? roundOf(was) + 1 : 1, ...(was?.sentBackHead ? { sentBackHead: was.sentBackHead } : {}), startedAt: at, ...(was ? { firstStartedAt: was.firstStartedAt ?? was.startedAt } : {}), updatedAt: at, movedAt: was ? movedAt(was) : at });
      }
      const due = Date.parse(at) - input.checkAfterMinutes * 60_000;
      const justEnded = (s: StoryRecord) => input.ended?.story === s.story && input.ended.run !== s.endedRun;
      const check = [...running].filter((story) => justEnded(stories.get(story)!) || Date.parse(stories.get(story)!.checkedAt ?? stories.get(story)!.startedAt) <= due);
      for (const story of check) stories.set(story, { ...stories.get(story)!, checkedAt: at, ...(input.ended?.story === story ? { endedRun: input.ended.run } : {}) });
      return {
        ...plan, running: [...running], check, resumed: plan.start.filter((s) => isStopped.has(s)),
        waiting: [...held.flatMap((s) => (s.reason === null ? [] : [{ story: s.story, reason: s.reason }])), ...overspent, ...plan.waiting],
      };
    });
  }

  /**
   * A pull request of the story was sent back: its review round is over. It goes on to the next round, or stops when
   * `hold` gives a reason. The same head asked again wakes nobody, because Rev and Tessa can both send it back and two runs of Cody
   * would then work on one branch. `noRun` says that none of his runs for this story is live or queued, so the first came to nothing: he
   * is woken once more. Null: the story is not in progress.
   */
  nextRound(productId: string, story: string, head: string, hold: (s: StoryRecord) => string | null, noRun = false): Promise<NextRound | null> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (!known || (known.state !== 'running' && known.state !== 'stopped')) return null;
      const round = roundOf(known);
      const { retried: _retried, rewoken: _rewoken, ...onward } = known;
      if (known.state === 'stopped') return { go: false, round, reason: known.reason! };
      if (known.sentBackHead === head) {
        if (!noRun || known.rewoken) return { go: false, round, again: true, reason: noRun ? WOKEN_TWICE : ALREADY_SENT_BACK };
        stories.set(story, { ...known, rewoken: true, updatedAt: at });
        return { go: true, round };
      }
      const reason = hold(known);
      if (reason) stories.set(story, { ...known, state: 'stopped', reason, sentBackHead: head, updatedAt: at, movedAt: at });
      else stories.set(story, { ...onward, round: round + 1, sentBackHead: head, updatedAt: at, movedAt: at });
      return reason ? { go: false, round, reason } : { go: true, round: round + 1 };
    });
  }

  /** The same for small work, which has no place here. Null: wake Cody; otherwise why not. */
  smallSendBack(productId: string, story: string, head: string, noRun = false): Promise<string | null> {
    return this.changes.run(async () => {
      const heads = this.small.get(productId) ?? {};
      const was = heads[story]?.head === head ? heads[story] : undefined;
      if (was && (!noRun || was.rewoken)) return noRun ? WOKEN_TWICE : ALREADY_SENT_BACK;
      const small = new Map(this.small).set(productId, { ...heads, [story]: { head, ...(was ? { rewoken: true as const } : {}) } });
      await this.save(this.products, this.closed, small);
      this.small = small;
      return null;
    });
  }

  /** `done`: its place is free and stories that need it may start. `released`: its place is free and it may start again, also when asked twice. */
  finish(productId: string, story: string, outcome: 'done' | 'released'): Promise<boolean> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (!known) return outcome === 'released';
      if (known.state !== outcome) stories.set(story, ended(known, outcome, at));
      return true;
    });
  }

  /**
   * Its run of Cody ended with nothing to show and nothing to wait for. The first time, Cody may try again and the story
   * keeps its place (true). The second time it gives its place back (false). Flo starts it again after a while, and stops for the
   * team after five such runs in all without anything new between them (skills/flow-ops/flow_story.py), so a run that always fails is
   * not paid for without end. Null: the story is not in progress.
   */
  lost(productId: string, story: string): Promise<boolean | null> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (known?.state !== 'running') return null;
      if (known.retried) stories.set(story, ended(known, 'released', at));
      else stories.set(story, { ...known, retried: true, checkedAt: at, updatedAt: at });
      return !known.retried;
    });
  }

  /** A person gives back the place of a story in progress, or withdraws one that stopped. A story that is done stays done. */
  release(productId: string, story: string): Promise<boolean> {
    return this.change(productId, (stories, at) => {
      const known = stories.get(story);
      if (known?.state === 'running' || known?.state === 'stopped') stories.set(story, ended(known, 'released', at));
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
        // A phase in which a story starts is open again.
        const started = [...stories.values()].filter((s) => s.state === 'running' && before.get(s.story)?.state !== 'running').map((s) => s.phase);
        const closed = new Map(this.closed);
        if (started.length) closed.set(productId, (closed.get(productId) ?? []).filter((p) => !started.includes(p)));
        await this.save(products, closed, this.small);
        this.closed = closed;
        this.products = products;
      }
      return result;
    });
  }

  protected load(products: Products, closed: Map<string, number[]>, small: SmallWork): void { this.products = products; this.closed = closed; this.small = small; }
  protected async save(_products: Products, _closed: Map<string, number[]>, _small: SmallWork): Promise<void> { /* in memory only */ }
}

const isRecord = (v: unknown): v is StoryRecord => {
  const r = v as StoryRecord | null;
  return Boolean(r) && typeof r === 'object' && typeof r!.story === 'string' && Number.isInteger(r!.phase)
    && ['running', 'stopped', 'released', 'done'].includes(r!.state) && (r!.round === undefined || Number.isInteger(r!.round))
    && (r!.state !== 'stopped' || typeof r!.reason === 'string') && typeof r!.startedAt === 'string' && typeof r!.updatedAt === 'string';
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
    const closed = (kept as { closed_phases?: unknown }).closed_phases ?? {};
    if (typeof closed !== 'object' || Array.isArray(closed) || !Object.values(closed as object).every((l) => Array.isArray(l) && l.every((p) => Number.isSafeInteger(p)))) throw new KeptFileError(this.file + ' does not hold a list of closed phases');
    const small = (kept as { small_sent_back?: unknown }).small_sent_back ?? {};
    const heads = (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every((h) => typeof (h as { head?: unknown } | null)?.head === 'string');
    if (typeof small !== 'object' || Array.isArray(small) || !Object.values(small as object).every(heads)) throw new KeptFileError(this.file + ' does not hold the small work that was sent back');
    this.load(loaded, new Map(Object.entries(closed as Record<string, number[]>)), new Map(Object.entries(small)) as SmallWork);
  }

  protected override async save(products: Products, closed: Map<string, number[]>, small: SmallWork): Promise<void> {
    const out = Object.fromEntries([...products].map(([id, stories]) => [id, [...stories.values()]]));
    await writeDataFile(this.file, JSON.stringify({ products: out, closed_phases: Object.fromEntries([...closed].filter(([, phases]) => phases.length)), ...(small.size ? { small_sent_back: Object.fromEntries(small) } : {}) }, null, 2) + '\n');
  }
}
