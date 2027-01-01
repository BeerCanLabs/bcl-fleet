// /api/products/:product/stories: what Flo asks before it wakes Cody for a story (skills/stories). The access table
// decides who may call it; this file reads the request and answers.

import type { ProductConfig } from '../config/schema.ts';
import { phaseBudget, phaseHold, roundHold, type PhaseBudget } from './budget.ts';
import { mapProgress, demosOf, neededDemoHold, planMap, type MapProgress, type ProgressRecords } from '../maps/progress.ts';
import { currentMaps, currentRecords, placeNow } from '../maps/changed-map.ts';
import type { MapProgressStore } from '../maps/progress-store.ts';
import { findLoop, storyName, type PlannedStory } from './plan.ts';
import { roundOf, type StoryBoard, type StoryRecord } from './board.ts';
import type { MeasuredRun } from './factory-costs.ts';
import { COST_AGENTS, type RunCost, type RunCostStore } from './run-costs.ts';

/** The product's approved maps and what was recorded about them (docs/map-progress.md). */
export interface ApprovedMap { mapId: string; revision: number; data: unknown }
/** `maps`: in the order they were approved. */
export interface MapRecords { store: MapProgressStore; maps: () => ApprovedMap[] }

export interface StoryAnswer { status: number; body: unknown }

export interface StoryRequest {
  method: string;
  /** The segments after `stories`. */
  path: string[];
  product: { productId: string; repos: string[] };
  config: ProductConfig;
  body: () => Promise<unknown>;
  progress: MapRecords;
  /** Told which story a run of Cody was for, so the run's cost counts toward it. */
  ranFor?: (run: string, story: string) => Promise<void>;
}

const MAX_STORIES = 500;
const STORY = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)?([1-9]\d{0,8})$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): string => { const t = typeof v === 'string' ? v.trim() : ''; return t.length <= max ? t : ''; };
/** An https address without a name or password in it, or ''. */
const webAddress = (v: unknown): string => {
  const raw = text(v, 500), url = URL.canParse(raw) ? new URL(raw) : null;
  return url?.protocol === 'https:' && !url.username && !url.password ? url.href : '';
};
const invalid = (...errors: string[]): StoryAnswer => ({ status: 400, body: { error: 'stories_invalid', errors } });

/**
 * One name for one story, however it was written: `12`, `#12` and `acme/shop#12` are the same story of a product whose
 * only repo is acme/shop. With several repos the repo must be named. Null when it names no story of this product.
 */
export function storyKey(raw: unknown, repos: string[]): string | null {
  const m = STORY.exec(typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '');
  if (!m) return null;
  const repo = m[1] ? repos.find((r) => r.toLowerCase() === m[1]!.toLowerCase()) : repos.length === 1 ? repos[0] : undefined;
  if (!repo) return null;
  return repos.length === 1 ? m[2]! : `${repo}#${m[2]}`;
}

/**
 * The name a story is kept under. One in the product's main repo keeps its bare number when the product gets another repo,
 * so what is kept about it is still found, and an agent may name it as it was told. `known` are the names there are records
 * under: one that was kept as owner/name#12 before goes on under that name.
 */
export function keptStory(raw: unknown, repos: string[], known: readonly string[] = []): string | null {
  const key = storyKey(raw, repos) ?? storyKey(raw, repos.slice(0, 1));
  const main = `${repos[0]}#`;
  const short = key?.startsWith(main) ? key.slice(main.length) : key;
  if (!short || short.includes('#') || known.includes(short)) return short;
  return known.find((k) => k.toLowerCase() === (main + short).toLowerCase()) ?? short;
}

/** The names of the product's stories that something is kept about. */
export const knownStories = (board: StoryBoard, productId: string, records?: Readonly<Partial<ProgressRecords>>): string[] =>
  [...board.list(productId), ...(records?.links ?? []), ...(records?.left ?? []), ...(records?.dropped ?? [])].map((r) => r.story);

interface Place { story: string; map: string; demo: string; ready: boolean }

function readStories(raw: unknown, repos: string[], known: string[]): { stories: PlannedStory[]; finished: string[]; places: Place[] } | string {
  if (!Array.isArray(raw) || raw.length > MAX_STORIES) return `stories must be a list of at most ${MAX_STORIES} stories`;
  const stories: PlannedStory[] = [];
  const finished: string[] = [];
  const places: Place[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const at = `stories[${i}]`;
    if (!isObject(item)) return `${at} must be an object`;
    const story = keptStory(item.story, repos, known);
    if (!story) return `${at}.story must be the number of a story issue in this product${repos.length > 1 ? ', written owner/name#number' : ''}`;
    if (seen.has(story)) return `${at}: ${storyName(story)} is listed twice`;
    seen.add(story);
    if (item.done !== undefined && typeof item.done !== 'boolean') return `${at}.done must be true or false`;
    const needs = item.depends_on ?? [];
    if (!Array.isArray(needs) || needs.length > MAX_STORIES) return `${at}.depends_on must be a list of stories`;
    const dependsOn = needs.map((d) => keptStory(d, repos, known));
    if (dependsOn.some((d) => d === null)) return `${at}.depends_on names something that is not a story of this product`;
    if (dependsOn.includes(story)) return `${at}: ${storyName(story)} cannot depend on itself`;
    if ((item.map === undefined) !== (item.demo === undefined)) return `${at} must name both map and demo, or neither`;
    if (item.map !== undefined) {
      if (typeof item.map !== 'string' || typeof item.demo !== 'string') return `${at}.map and ${at}.demo must be the ids of an approved map and of a demo on it`;
      places.push({ story, map: item.map, demo: item.demo, ready: item.ready !== false || item.done === true });
    }
    if (item.ready !== undefined && typeof item.ready !== 'boolean') return `${at}.ready must be true or false`;
    // Named so that its demo counts it; it is not offered to start.
    if (item.ready === false && item.done !== true) continue;
    if (item.done === true) finished.push(story);
    else stories.push({ story, dependsOn: [...new Set(dependsOn as string[])] });
  }
  const loop = findLoop(stories);
  if (loop) return `these stories wait for each other, so none could start: ${loop.map(storyName).join(', ')}`;
  return { stories, finished, places };
}

/**
 * Stories have already started or ended when this is written, so a failed write must not make Flo think they have not. The
 * map then shows an older reason until the next call.
 */
function keepNote(write: () => void): void {
  try { write(); } catch (err) { console.error(`map progress was not saved: ${(err as Error).message}`); }
}

export async function answerStories(board: StoryBoard, costs: RunCostStore, req: StoryRequest): Promise<StoryAnswer> {
  const { product: { productId, repos }, config } = req;
  const { store } = req.progress;
  let read: ApprovedMap[] | undefined;
  /** Read once for each request. */
  const maps = () => (read ??= req.progress.maps());
  const names = () => knownStories(board, productId, store.get(productId));
  const limit = config.stories.max_parallel;
  const action = req.path.join('/');
  const budgetOf = (phase: number): PhaseBudget => phaseBudget(config, costs.listByProduct(productId), phase);
  const going = (story: string): boolean => board.list(productId).some((s) => s.story === story && (s.state === 'running' || s.state === 'stopped'));
  /** Its demo is another one on the map that counts now, so it is not Ready (quality/ready.ts), or it runs its last round on the old one. */
  const behind = (story: string, records = currentRecords(store.get(productId), maps())): string | null => {
    const left = records.left.find((l) => l.story === story);
    if (left) return `is not Ready: ${left.reason}`;
    return (going(story) && records.links.find((l) => l.story === story)?.ends) || null;
  };
  const holdRound = (s: StoryRecord): string | null => roundHold(config, costs.listByProduct(productId), s.story, roundOf(s));

  /** The demos to check now: of these stories, or that no story is linked to. */
  const toCheck = (of: string[]) => {
    const list = progress().flatMap((m) => m.demos.filter((d) => d.to_check && (!d.stories.length || d.stories.some((s) => of.includes(s.story)))).map((d) => ({ map: m.map, demo: d.demo })));
    return list.length ? { demos_to_check: list } : {};
  };
  const progress = (): MapProgress[] => {
    const all = maps();
    const records = currentRecords(store.get(productId), all);
    return currentMaps(all).map((m) => mapProgress(m, board.list(productId), records));
  };

  if (req.method === 'GET' && action === '') {
    const phase = board.currentPhase(productId);
    return { status: 200, body: { productId, limit, stories: board.list(productId), budget: phase === null ? null : budgetOf(phase), maps: progress() } };
  }

  if (req.method === 'POST' && action === 'next') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    const read = readStories(input.stories, repos, names());
    if (typeof read === 'string') return invalid(read);
    // Without a phase nothing is asked to start: Flo only says which demos these stories are for, as soon as she knows them.
    const placesOnly = input.phase === undefined && input.ended === undefined && !read.stories.length && !read.finished.length;
    if (!placesOnly && (!Number.isSafeInteger(input.phase) || (input.phase as number) < 1)) return invalid('phase must be the number of the phase issue');
    const phase = input.phase as number;
    let ended: { story: string; run: string } | undefined;
    if (input.ended !== undefined) {
      const e = isObject(input.ended) ? input.ended : {};
      const story = keptStory(e.story, repos, names());
      if (!story || typeof e.run !== 'string' || !RUN_ID.test(e.run)) return invalid('ended must have the story and the run of Cody that ended');
      ended = { story, run: e.run };
      await req.ranFor?.(e.run, story);
    }
    // A place that is not on an approved map is reported and left out; it holds no work up.
    const approved = maps();
    const onMap = (p: Place) => approved.some((m) => m.mapId === p.map && demosOf(m.data).some((d) => d.id === p.demo));
    // One that stopped on a demo that was changed gives its place back before it can get a new one: on the new demo it is a new story.
    for (const s of board.list(productId)) if (s.state === 'stopped' && behind(s.story) !== null) await board.release(productId, s.story);
    // A story that already has this place keeps it, whether it names the map that counts now or an earlier one with the same demo.
    const now = placeNow(approved);
    const has = (p: Place) => store.get(productId).links.some((l) => l.story === p.story && l.demo === p.demo && now(l.map, l.demo).map === now(p.map, p.demo).map);
    // One that still runs on a demo that was changed can name the new one by now. That demo waits for it, and its round there ends first.
    store.roundsOver(productId, store.get(productId).links.filter((l) => l.ends && (!going(l.story) || read.finished.includes(l.story))).map((l) => l.story));
    const ends = (p: Place) => (going(p.story) && !read.finished.includes(p.story) ? behind(p.story) : null);
    store.link(productId, read.places.filter((p) => onMap(p) && !has(p)).map((p) => { const why = ends(p); return why ? { ...p, ends: why } : p; }));
    const problems = read.places.filter((p) => !onMap(p)).map((p) => `${storyName(p.story)}: demo ${p.demo.slice(0, 60)} is not on an approved map ${p.map.slice(0, 60)} of this product`);
    if (placesOnly) return { status: 200, body: { productId, ...(problems.length ? { map_problems: problems } : {}) } };
    // A story that has started goes on. A new one waits until the demos its own demo needs are green.
    const finished = new Set(read.finished);
    const known = board.list(productId).map((s) => (finished.has(s.story) ? { ...s, state: 'done' as const } : s));
    const records = currentRecords(store.get(productId), approved);
    const planned = currentMaps(approved).map((m) => planMap(m, known, records));
    const early = read.stories.flatMap(({ story }) => {
      if (known.some((s) => s.story === story && (s.state === 'running' || s.state === 'stopped'))) return [];
      const reason = behind(story, records);
      if (reason) return [{ story, reason, noStories: [] }];
      const hold = neededDemoHold(story, planned, records);
      return hold ? [{ story, ...hold }] : [];
    });
    const stories = read.stories.filter((s) => !early.some((e) => e.story === s.story));
    const next = await board.next(productId, { phase, stories, finished: read.finished, limit, checkAfterMinutes: config.stories.check_after_minutes, ...(ended ? { ended } : {}), hold: () => phaseHold(budgetOf(phase)), holdStopped: holdRound });
    const waiting = [...next.waiting, ...early.map(({ story, reason }) => ({ story, reason }))];
    keepNote(() => store.planned(productId, [...next.start, ...read.finished], waiting));
    const bare = [...new Map(early.flatMap((e) => e.noStories).map((d) => [`${d.map}/${d.demo}`, d])).values()];
    return { status: 200, body: { productId, phase, limit, ...next, waiting, budget: budgetOf(phase), ...(problems.length ? { map_problems: problems } : {}), ...(bare.length ? { demos_without_stories: bare } : {}), ...toCheck(read.finished) } };
  }

  if (req.method === 'POST' && action === 'next-round') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    const story = keptStory(input.story, repos, names());
    if (!story) return invalid('story must be the number of a story issue in this product');
    if (typeof input.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(input.head_sha)) return invalid('head_sha must be the full commit id of the pull request head that was sent back');
    let budget: PhaseBudget | undefined;
    const over = behind(story);
    const next = await board.nextRound(productId, story, input.head_sha, (s) => {
      budget = budgetOf(s.phase);
      return over ?? phaseHold(budget) ?? holdRound(s);
    }, input.no_live_run === true);
    // Its round is over and there is no next one for a demo that was changed, so it gives its place back.
    if (over !== null && next && !next.go && !next.again) await board.release(productId, story);
    if (over !== null && !next && board.list(productId).some((s) => s.story === story && s.state === 'released')) return { status: 200, body: { productId, story, go: false, reason: over, budget: budgetOf(board.list(productId).find((s) => s.story === story)!.phase) } };
    if (!next && input.small_work === true && !board.list(productId).some((s) => s.story === story)) {
      // Small work (process/small-work.md) has no place on the board. Only the phase budget holds it.
      const phase = board.currentPhase(productId);
      const reason = phase === null ? null : phaseHold(budgetOf(phase));
      const again = reason === null ? await board.smallSendBack(productId, story, input.head_sha, input.no_live_run === true) : null;
      return { status: 200, body: { productId, story, go: reason === null && again === null, ...(reason ? { reason } : again ? { again: true, reason: again } : {}), budget: phase === null ? null : budgetOf(phase) } };
    }
    if (!next) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} is not in progress`] } };
    if (next.go) keepNote(() => store.wait(productId, story, null));
    budget ??= budgetOf(board.list(productId).find((s) => s.story === story)!.phase);
    return { status: 200, body: { productId, story, ...next, budget } };
  }

  if (req.method === 'POST' && action === 'release') {
    const input = await req.body();
    const story = keptStory(isObject(input) ? input.story : null, repos, names());
    if (!story) return invalid('story must be the number of a story issue in this product');
    if (!(await board.release(productId, story))) return { status: 409, body: { error: 'story_done', errors: [`${storyName(story)} is done, so it has no place to give back`] } };
    keepNote(() => store.wait(productId, story, null));
    return { status: 200, body: { productId, story, outcome: 'released' } };
  }

  if (req.method === 'POST' && action === 'close-phase') {
    const input = await req.body();
    const phase = isObject(input) ? input.phase : null;
    if (!Number.isSafeInteger(phase) || (phase as number) < 1) return invalid('phase must be the number of the phase issue');
    const going = await board.closePhase(productId, phase as number);
    if (going.length) return { status: 409, body: { error: 'phase_in_progress', errors: [`phase #${phase} still has stories in progress: ${going.map(storyName).join(', ')}`] } };
    return { status: 200, body: { productId, phase, closed: true, budget: budgetOf(phase as number) } };
  }

  if (req.method === 'POST' && action === 'finish') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    const story = keptStory(input.story, repos, names());
    if (!story) return invalid('story must be the number of a story issue in this product');
    const { outcome } = input;
    if (outcome === 'lost') {
      // The round it was in is over, and there is no next one for a demo that is another one now.
      const over = behind(story) !== null && board.list(productId).some((s) => s.story === story && s.state === 'running');
      const retry = over ? !(await board.release(productId, story)) : await board.lost(productId, story);
      if (retry === null) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} is not in progress`] } };
      return { status: 200, body: { productId, story, outcome: retry ? 'lost' : 'released', retry } };
    }
    if (outcome === 'dropped') {
      const was = board.list(productId).find((s) => s.story === story);
      if (was?.state === 'done') return { status: 409, body: { error: 'story_done', errors: [`${storyName(story)} is done, so it cannot be dropped`] } };
      const links = () => currentRecords(store.get(productId), maps()).links;
      const demoOf = links().filter((l) => l.story === story);
      if (was) await board.release(productId, story);
      store.drop(productId, story);
      const others = links().filter((l) => demoOf.some((d) => d.map === l.map && d.demo === l.demo)).map((l) => l.story);
      return { status: 200, body: { productId, story, outcome, ...toCheck(others) } };
    }
    if (outcome === 'reopened') {
      const was = board.list(productId).find((s) => s.story === story);
      if (!was) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} was not started`] } };
      if (was.state === 'done') await board.finish(productId, story, 'released');
      return { status: 200, body: { productId, story, outcome } };
    }
    if (outcome !== 'done' && outcome !== 'released') return invalid('outcome must be done, released, lost, reopened or dropped');
    if (!(await board.finish(productId, story, outcome))) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} was not started`] } };
    if (outcome === 'done') keepNote(() => store.wait(productId, story, null));
    return { status: 200, body: { productId, story, outcome, ...(outcome === 'done' ? toCheck([story]) : {}) } };
  }

  if (req.method === 'POST' && action === 'waiting') {
    const input = await req.body();
    const story = keptStory(isObject(input) ? input.story : null, repos, names());
    if (!isObject(input) || !story) return invalid('story must be the number of a story issue in this product');
    if (input.on === null) store.wait(productId, story, null);
    else {
      const on = text(input.on, 100), reason = text(input.reason, 400);
      if (board.list(productId).some((s) => s.story === story && s.state === 'done')) return { status: 409, body: { error: 'story_done', errors: [`${storyName(story)} is done, so it waits for nobody; reopen it first`] } };
      if (!on || !reason) return invalid('on must say whom the story waits for (at most 100 characters) and reason why (at most 400), or on must be null when it waits for nobody');
      store.wait(productId, story, { on, reason });
    }
    return { status: 200, body: { productId, story, waiting: input.on !== null } };
  }

  if (req.method === 'POST' && action === 'demo-check') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    const all = maps();
    const asked = all.find((m) => m.mapId === input.map);
    const place = asked && typeof input.demo === 'string' && demosOf(asked.data).some((d) => d.id === input.demo) ? placeNow(all)(asked.mapId, input.demo) : null;
    if (place?.reason) return { status: 409, body: { error: 'demo_changed', errors: [place.reason] } };
    const map = place && all.find((m) => m.mapId === place.map);
    const demo = map && demosOf(map.data).find((d) => d.id === input.demo);
    if (!map || !demo) return invalid('map and demo must be the ids of an approved map of this product and of a demo on it');
    const evidence = text(input.evidence, 500);
    if (typeof input.passed !== 'boolean') return invalid('passed must be true or false');
    if (typeof input.commit !== 'string' || !/^[0-9a-f]{40}$/.test(input.commit)) return invalid('commit must be the full commit id the checks ran on');
    if (!evidence) return invalid('evidence must say where the result can be seen, in at most 500 characters');
    const states = progress().find((m) => m.map === map.mapId)!.demos;
    const mine = states.find((d) => d.demo === demo.id)!;
    const open = mine.stories.filter((s) => s.state !== 'done');
    const early = mine.stories.length ? [] : states.filter((d) => demo.needs.includes(d.demo) && d.state !== 'done');
    if (mine.changed) return { status: 409, body: { error: 'demo_not_built', errors: [mine.reason!] } };
    if (early.length) return { status: 409, body: { error: 'demo_not_built', errors: [`this demo shows what others built, and ${early.map((d) => `"${d.name}"`).join(', ')} ${early.length === 1 ? 'is' : 'are'} not green yet`] } };
    if (open.length) return { status: 409, body: { error: 'demo_not_built', errors: [`${open.map((s) => storyName(s.story)).join(', ')} of this demo ${open.length === 1 ? 'is' : 'are'} not done yet`] } };
    // Only a link for people, so one that is no web address is left out and holds nothing up.
    const address = webAddress(input.address);
    store.check(productId, { map: map.mapId, demo: demo.id, passed: input.passed, commit: input.commit, evidence, ...(address ? { address } : {}) });
    return { status: 200, body: { productId, map: map.mapId, demo: progress().find((m) => m.map === map.mapId)!.demos.find((d) => d.demo === demo.id), ...toCheck([]) } };
  }

  return { status: 404, body: { error: 'not_found' } };
}

export interface FinishedRunInput { runId?: unknown; productId?: unknown; costUsd?: unknown; agent?: unknown; story?: unknown; phase?: unknown; round?: unknown }

/** The parts of the request that say what a run was for, or what is wrong with them. */
export function runPlace(product: { repos: string[] }, input: FinishedRunInput, known: string[]): { story?: string; phase?: number; round?: number; errors: string[] } {
  const errors: string[] = [];
  if (typeof input.runId !== 'string' || !RUN_ID.test(input.runId)) errors.push('runId is required');
  if (input.agent !== undefined && !(COST_AGENTS as readonly unknown[]).includes(input.agent)) errors.push(`agent must be one of ${COST_AGENTS.join(', ')}`);
  const story = input.story === undefined ? undefined : keptStory(input.story, product.repos, known);
  if (story === null) errors.push('story must be the number of a story issue in this product');
  for (const field of ['phase', 'round'] as const) {
    if (input[field] !== undefined && (!Number.isSafeInteger(input[field]) || (input[field] as number) < 1)) errors.push(`${field} must be a whole number of at least 1`);
  }
  return { ...(story ? { story } : {}), ...(input.phase !== undefined ? { phase: input.phase as number } : {}), ...(input.round !== undefined ? { round: input.round as number } : {}), errors };
}

/**
 * Records what a finished run cost, with the cost module on or off. A run of a story counts toward the story's phase and
 * current review round, and any other run toward the phase in progress, unless the request says otherwise. A run that was
 * recorded for no phase gets its phase when it is recorded again with one.
 */
export async function recordRunCost(
  board: StoryBoard,
  costs: RunCostStore,
  product: { productId: string; repos: string[] },
  config: ProductConfig,
  input: FinishedRunInput,
  now: () => string = () => new Date().toISOString(),
): Promise<{ row: RunCost; budget: PhaseBudget | null; note?: string } | { status: number; body: { error: string; errors: string[] } }> {
  const { errors, story } = runPlace(product, input, knownStories(board, product.productId));
  if (typeof input.costUsd !== 'number' || !Number.isFinite(input.costUsd) || input.costUsd < 0) errors.push('costUsd must be a non-negative finite number');
  if (errors.length) return { status: 400, body: { error: 'run_invalid', errors } };

  const { productId } = product;
  const known = story ? board.list(productId).find((s) => s.story === story) : undefined;
  // A run recorded before keeps its place: the phase in progress now is not a reason to move it.
  const before = await costs.getByRunId(input.runId as string);
  const phase = (input.phase as number | undefined) ?? known?.phase ?? (before ? undefined : board.currentPhase(productId) ?? undefined);
  const round = (input.round as number | undefined) ?? (known ? roundOf(known) : undefined);
  const row = await costs.record<RunCost>({
    runId: input.runId as string, productId, costUsd: input.costUsd as number, chargedAt: now(),
    ...(input.agent !== undefined ? { agent: input.agent as RunCost['agent'] } : {}),
    ...(phase !== undefined ? { phase } : {}), ...(story ? { story } : {}), ...(round !== undefined ? { round } : {}),
  });
  if (row.productId !== productId) return { status: 400, body: { error: 'run_invalid', errors: [`run ${row.runId} already belongs to another product`] } };
  if (row.phase === undefined) {
    return { row, budget: null, ...(config.phase.budget_usd === null ? {} : { note: 'no story has started yet and the run names no phase, so its cost counts toward no phase budget; record the run again with its phase once there is one' }) };
  }
  return { row, budget: phaseBudget(config, costs.listByProduct(productId), row.phase) };
}

/** Stores what the factory's ledger says a run cost. What nobody said is guessed: from the run it belongs to, else from the work in progress. */
export async function recordMeasured(board: StoryBoard, costs: RunCostStore, run: MeasuredRun, now: () => string = () => new Date().toISOString()): Promise<RunCost> {
  const { productId, final, inherited, ...measured } = run;
  const name = run.story ?? inherited.story;
  const story = name ? board.list(productId).find((s) => s.story === name) : undefined;
  const guess = {
    story: inherited.story,
    phase: story?.phase ?? inherited.phase ?? board.currentPhase(productId) ?? undefined,
    round: inherited.round ?? (story ? roundOf(story) : undefined),
    productId: inherited.productId !== undefined,
  };
  return costs.measure({ ...measured, productId, chargedAt: now(), factory: final ? 'final' : 'so-far' }, guess);
}

/** What an agent says a run was for, with the story's own phase and current round where it names none. */
export function placeSaid(board: StoryBoard, productId: string, place: Pick<RunCost, 'story' | 'phase' | 'round'>): Pick<RunCost, 'story' | 'phase' | 'round'> {
  const story = place.story ? board.list(productId).find((s) => s.story === place.story) : undefined;
  return story ? { phase: story.phase, round: roundOf(story), ...place } : place;
}
