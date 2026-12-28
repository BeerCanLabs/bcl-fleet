// /api/products/:product/stories: what Flo asks before it wakes Cody for a story (skills/stories). The access table
// decides who may call it; this file reads the request and answers.

import type { ProductConfig } from '../config/schema.ts';
import { phaseBudget, phaseHold, roundHold, type PhaseBudget } from './budget.ts';
import { findLoop, storyName, type PlannedStory } from './plan.ts';
import { ALREADY_SENT_BACK, roundOf, type StoryBoard, type StoryRecord } from './board.ts';
import type { MeasuredRun } from './factory-costs.ts';
import { COST_AGENTS, type RunCost, type RunCostStore } from './run-costs.ts';

export interface StoryAnswer { status: number; body: unknown }

export interface StoryRequest {
  method: string;
  /** The segments after `stories`. */
  path: string[];
  product: { productId: string; repos: string[] };
  config: ProductConfig;
  body: () => Promise<unknown>;
  /** Told which story a run of Cody was for, so the run's cost counts toward it. */
  ranFor?: (run: string, story: string) => Promise<void>;
}

const MAX_STORIES = 500;
const STORY = /^(?:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)?([1-9]\d{0,8})$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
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

function readStories(raw: unknown, repos: string[]): { stories: PlannedStory[]; finished: string[] } | string {
  if (!Array.isArray(raw) || raw.length > MAX_STORIES) return `stories must be a list of at most ${MAX_STORIES} stories`;
  const stories: PlannedStory[] = [];
  const finished: string[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const at = `stories[${i}]`;
    if (!isObject(item)) return `${at} must be an object`;
    const story = storyKey(item.story, repos);
    if (!story) return `${at}.story must be the number of a story issue in this product${repos.length > 1 ? ', written owner/name#number' : ''}`;
    if (seen.has(story)) return `${at}: ${storyName(story)} is listed twice`;
    seen.add(story);
    if (item.done !== undefined && typeof item.done !== 'boolean') return `${at}.done must be true or false`;
    const needs = item.depends_on ?? [];
    if (!Array.isArray(needs) || needs.length > MAX_STORIES) return `${at}.depends_on must be a list of stories`;
    const dependsOn = needs.map((d) => storyKey(d, repos));
    if (dependsOn.some((d) => d === null)) return `${at}.depends_on names something that is not a story of this product`;
    if (dependsOn.includes(story)) return `${at}: ${storyName(story)} cannot depend on itself`;
    if (item.done === true) finished.push(story);
    else stories.push({ story, dependsOn: [...new Set(dependsOn as string[])] });
  }
  const loop = findLoop(stories);
  if (loop) return `these stories wait for each other, so none could start: ${loop.map(storyName).join(', ')}`;
  return { stories, finished };
}

export async function answerStories(board: StoryBoard, costs: RunCostStore, req: StoryRequest): Promise<StoryAnswer> {
  const { product: { productId, repos }, config } = req;
  const limit = config.stories.max_parallel;
  const action = req.path.join('/');
  const budgetOf = (phase: number): PhaseBudget => phaseBudget(config, costs.listByProduct(productId), phase);
  const holdRound = (s: StoryRecord): string | null => roundHold(config, costs.listByProduct(productId), s.story, roundOf(s));

  if (req.method === 'GET' && action === '') {
    const phase = board.currentPhase(productId);
    return { status: 200, body: { productId, limit, stories: board.list(productId), budget: phase === null ? null : budgetOf(phase) } };
  }

  if (req.method === 'POST' && action === 'next') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    if (!Number.isSafeInteger(input.phase) || (input.phase as number) < 1) return invalid('phase must be the number of the phase issue');
    const read = readStories(input.stories, repos);
    if (typeof read === 'string') return invalid(read);
    const phase = input.phase as number;
    let ended: { story: string; run: string } | undefined;
    if (input.ended !== undefined) {
      const e = isObject(input.ended) ? input.ended : {};
      const story = storyKey(e.story, repos);
      if (!story || typeof e.run !== 'string' || !RUN_ID.test(e.run)) return invalid('ended must have the story and the run of Cody that ended');
      ended = { story, run: e.run };
      await req.ranFor?.(e.run, story);
    }
    const next = await board.next(productId, { phase, ...read, limit, checkAfterMinutes: config.stories.check_after_minutes, ...(ended ? { ended } : {}), hold: () => phaseHold(budgetOf(phase)), holdStopped: holdRound });
    return { status: 200, body: { productId, phase, limit, ...next, budget: budgetOf(phase) } };
  }

  if (req.method === 'POST' && action === 'next-round') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    const story = storyKey(input.story, repos);
    if (!story) return invalid('story must be the number of a story issue in this product');
    if (typeof input.head_sha !== 'string' || !/^[0-9a-f]{40}$/.test(input.head_sha)) return invalid('head_sha must be the full commit id of the pull request head that was sent back');
    let budget: PhaseBudget | undefined;
    const next = await board.nextRound(productId, story, input.head_sha, (s) => {
      budget = budgetOf(s.phase);
      return phaseHold(budget) ?? holdRound(s);
    }, input.not_woken === true);
    if (!next && input.small_work === true && !board.list(productId).some((s) => s.story === story)) {
      // Small work (process/small-work.md) has no place on the board. Only the phase budget holds it.
      const phase = board.currentPhase(productId);
      const reason = phase === null ? null : phaseHold(budgetOf(phase));
      const again = reason === null && !(await board.firstSmallSendBack(productId, story, input.head_sha)) && input.not_woken !== true;
      return { status: 200, body: { productId, story, go: reason === null && !again, ...(reason ? { reason } : again ? { again, reason: ALREADY_SENT_BACK } : {}), budget: phase === null ? null : budgetOf(phase) } };
    }
    if (!next) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} is not in progress`] } };
    budget ??= budgetOf(board.list(productId).find((s) => s.story === story)!.phase);
    return { status: 200, body: { productId, story, ...next, budget } };
  }

  if (req.method === 'POST' && action === 'release') {
    const input = await req.body();
    const story = storyKey(isObject(input) ? input.story : null, repos);
    if (!story) return invalid('story must be the number of a story issue in this product');
    if (!(await board.release(productId, story))) return { status: 409, body: { error: 'story_done', errors: [`${storyName(story)} is done, so it has no place to give back`] } };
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
    const story = storyKey(input.story, repos);
    if (!story) return invalid('story must be the number of a story issue in this product');
    const { outcome } = input;
    if (outcome === 'lost') {
      const retry = await board.lost(productId, story);
      if (retry === null) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} is not in progress`] } };
      return { status: 200, body: { productId, story, outcome: retry ? 'lost' : 'released', retry } };
    }
    if (outcome !== 'done' && outcome !== 'released') return invalid('outcome must be done, released or lost');
    if (!(await board.finish(productId, story, outcome))) return { status: 404, body: { error: 'story_not_started', errors: [`${storyName(story)} was not started`] } };
    return { status: 200, body: { productId, story, outcome } };
  }

  return { status: 404, body: { error: 'not_found' } };
}

export interface FinishedRunInput { runId?: unknown; productId?: unknown; costUsd?: unknown; agent?: unknown; story?: unknown; phase?: unknown; round?: unknown }

/** The parts of the request that say what a run was for, or what is wrong with them. */
export function runPlace(product: { repos: string[] }, input: FinishedRunInput): { story?: string; phase?: number; round?: number; errors: string[] } {
  const errors: string[] = [];
  if (typeof input.runId !== 'string' || !RUN_ID.test(input.runId)) errors.push('runId is required');
  if (input.agent !== undefined && !(COST_AGENTS as readonly unknown[]).includes(input.agent)) errors.push(`agent must be one of ${COST_AGENTS.join(', ')}`);
  const story = input.story === undefined ? undefined : storyKey(input.story, product.repos);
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
  const { errors, story } = runPlace(product, input);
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
