// /api/products/:product/stories: what Flo asks before it wakes Cody for a story (skills/stories). The access table
// decides who may call it; this file reads the request and answers.

import type { ProductConfig } from '../config/schema.ts';
import { findLoop, storyName, type PlannedStory } from './plan.ts';
import type { StoryBoard } from './board.ts';

export interface StoryAnswer { status: number; body: unknown }

export interface StoryRequest {
  method: string;
  /** The segments after `stories`. */
  path: string[];
  product: { productId: string; repos: string[] };
  config: ProductConfig;
  body: () => Promise<unknown>;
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

export async function answerStories(board: StoryBoard, req: StoryRequest): Promise<StoryAnswer> {
  const { product: { productId, repos }, config } = req;
  const limit = config.stories.max_parallel;
  const action = req.path.join('/');

  if (req.method === 'GET' && action === '') return { status: 200, body: { productId, limit, stories: board.list(productId) } };

  if (req.method === 'POST' && action === 'next') {
    const input = await req.body();
    if (!isObject(input)) return invalid('the request body must be a JSON object');
    if (!Number.isSafeInteger(input.phase) || (input.phase as number) < 1) return invalid('phase must be the number of the phase issue');
    const read = readStories(input.stories, repos);
    if (typeof read === 'string') return invalid(read);
    let ended: { story: string; run: string } | undefined;
    if (input.ended !== undefined) {
      const e = isObject(input.ended) ? input.ended : {};
      const story = storyKey(e.story, repos);
      if (!story || typeof e.run !== 'string' || !RUN_ID.test(e.run)) return invalid('ended must have the story and the run of Cody that ended');
      ended = { story, run: e.run };
    }
    const next = await board.next(productId, { phase: input.phase as number, ...read, limit, checkAfterMinutes: config.stories.check_after_minutes, ...(ended ? { ended } : {}) });
    return { status: 200, body: { productId, phase: input.phase, limit, ...next } };
  }

  if (req.method === 'POST' && action === 'release') {
    const input = await req.body();
    const story = storyKey(isObject(input) ? input.story : null, repos);
    if (!story) return invalid('story must be the number of a story issue in this product');
    if (!(await board.release(productId, story))) return { status: 409, body: { error: 'story_done', errors: [`${storyName(story)} is done, so it has no place to give back`] } };
    return { status: 200, body: { productId, story, outcome: 'released' } };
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
