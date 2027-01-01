// /api/demos/:product/:map: what the demos of an approved map have come to, who signs one off, and to whom the team gives
// that (docs/map-progress.md). It has its own address because somebody outside the team may be named for it, and that
// person sees nothing else of the product.

import { randomUUID } from 'node:crypto';
import type { TeamMember } from '../registry/product.ts';
import type { StoryBoard, StoryRecord } from '../stories/board.ts';
import type { ApprovedMap, StoryAnswer } from '../stories/routes.ts';
import { storyName } from '../stories/plan.ts';
import type { RunCost } from '../stories/run-costs.ts';
import { currentRecords, fromMapOn, placeNow } from './changed-map.ts';
import { delegationsFor, demosOf, mapProgress, type Delegation, type Signer } from './progress.ts';
import type { MapProgressStore } from './progress-store.ts';

/** The agents that have a tool to sign a demo off (skills/qa). */
export const SIGNING_AGENTS = ['tessa'] as const;

export interface DemoRequest {
  method: string;
  /** The segments after the map. */
  path: string[];
  product: { productId: string; name: string; team?: TeamMember[] };
  /** The id of the map that was asked for, and the product's approved maps in the order they were approved. */
  map: string;
  maps: ApprovedMap[];
  who: Signer;
  body: () => Promise<unknown>;
  /** Where the product runs now, when a deployment of it is recorded. */
  url?: string;
  /** What the product's runs cost so far. Only the team sees it. */
  costs?: RunCost[];
  /** Why the portal cannot read what runs cost now. */
  costsNote?: string;
  /**
   * Wakes Flo, who works on events: work behind a demo may start, or an agent has something to try. Answers why it could
   * not, or null. What was recorded stays recorded either way.
   */
  tellFlo?: (change: DemoChanged) => Promise<string | null>;
}

/** What a story took: from its first start until it was done, or until now, and what the runs known to be for it cost. */
export interface StoryTotal { story: string; state: string; started: string; done?: string; costUsd: number; runs: number; /** A run may still spend. */ soFar?: true }

export function storyTotals(stories: StoryRecord[], costs: RunCost[]): StoryTotal[] {
  return stories.map((s) => {
    const runs = costs.filter((c) => c.story === s.story);
    return {
      story: storyName(s.story), state: s.state, started: s.firstStartedAt ?? s.startedAt, ...(s.state === 'done' ? { done: s.updatedAt } : {}),
      costUsd: Math.round(runs.reduce((sum, r) => sum + r.costUsd, 0) * 1e6) / 1e6, runs: runs.length, ...(runs.some((r) => r.factory === 'so-far') ? { soFar: true as const } : {}),
    };
  });
}

export interface DemoChanged { id: string; map: string; demo?: string; change: 'signed-off' | 'not-right' | 'taken-back' | 'delegated' | 'asked'; note: string }

/** Who may sign off and delegate for the team: anyone on it (the owner's decision, docs/map-progress.md). The only place that says so. */
export function mayActForTeam(who: Signer, team: TeamMember[] = []): boolean {
  return who.kind === 'person' && team.some((m) => m.id === who.id);
}

const same = (a: Signer, b: Signer): boolean => a.kind === b.kind && a.id === b.id;
const refuse = (status: number, error: string, ...errors: string[]): StoryAnswer => ({ status, body: { error, errors } });
const text = (v: unknown, max: number): string | null => { const t = typeof v === 'string' ? v.trim() : ''; return t.length <= max ? t : null; };
const PERSON = /^\S{1,200}$/;

export async function answerDemos(store: MapProgressStore, board: StoryBoard, agents: readonly string[], req: DemoRequest): Promise<StoryAnswer> {
  const { product, maps, who } = req;
  // An earlier map of the epic leads to the one that counts now.
  const map = fromMapOn(maps, req.map).at(-1) ?? null;
  const id = product.productId;
  const onTeam = mayActForTeam(who, product.team);
  const current = () => currentRecords(store.get(id), maps);
  const mine = (d: Delegation) => !d.endedAt && d.map === map?.mapId && same(d.to, who);
  // The same answer whether the product, the map or the right to see it is missing.
  if (!map || !(onTeam || current().delegations.some(mine))) return refuse(404, 'demos_not_found', 'there is no such map for you');
  const progress = () => mapProgress(map, board.list(id), current());
  const action = req.path.join('/');
  const told = async (change: Omit<DemoChanged, 'map'>): Promise<{ flo_not_told?: string }> => {
    const why = await req.tellFlo?.({ map: map.mapId, ...change }) ?? null;
    return why === null ? {} : { flo_not_told: why };
  };

  if (req.method === 'GET' && action === '') {
    const records = current();
    const p = progress();
    const states = new Map(board.list(id).map((s) => [s.story, s.state]));
    const placed = new Set(records.links.map((l) => l.story));
    return {
      status: 200,
      body: {
        product: { id, name: product.name, ...(req.url ? { url: req.url } : {}) }, ...p,
        ...(onTeam ? {
          not_on_a_map: board.list(id).filter((s) => !placed.has(s.story)).map((s) => ({ story: storyName(s.story), state: s.state })),
          left_behind: records.left.filter((l) => l.now === map.mapId && states.get(l.story) !== 'done').map((l) => ({ story: storyName(l.story), state: states.get(l.story) ?? 'not_started', reason: l.reason })),
          delegations: records.delegations.filter((d) => d.map === map.mapId && !d.endedAt),
          agents,
          story_totals: storyTotals(board.list(id).filter((s) => p.demos.some((d) => d.stories.some((x) => x.story === s.story))), req.costs ?? []),
          ...(req.costsNote ? { costs_note: req.costsNote } : {}),
        } : {}),
        may_sign: p.demos.filter((d) => d.interactive && (onTeam || delegationsFor(records, map.mapId, d.demo).some((x) => same(x.to, who)))).map((d) => d.demo),
        on_team: onTeam,
        history: records.signOffs.filter((x) => x.map === map.mapId),
      },
    };
  }
  if (req.method !== 'POST') return refuse(404, 'not_found');

  const read = await req.body();
  const input = (read && typeof read === 'object' && !Array.isArray(read) ? read : {}) as Record<string, unknown>;
  const demo = demosOf(map.data).find((d) => d.id === input.demo);
  const invalid = (...errors: string[]) => refuse(400, 'demo_invalid', ...errors);
  const now = () => progress().demos.find((d) => d.demo === demo?.id);
  // Said on a page of the earlier map that was still open: about another demo than the one that has this id now, or about them all.
  if (req.map !== map.mapId && !action.endsWith('/end') && action !== 'tell-flo') {
    const other = typeof input.demo === 'string' ? placeNow(maps)(req.map, input.demo).reason : `the team approved a changed map after ${req.map}, ${map.mapId}, so please look at that one first`;
    if (other) return refuse(409, 'demo_changed', other);
  }
  if (action !== 'delegations' && action !== 'tell-flo' && !/^delegations\/[^/]+\/end$/.test(action) && !demo) return invalid('demo must be the id of a demo on this map');

  if (action === 'sign-offs') {
    const by = delegationsFor(current(), map.mapId, demo!.id).find((d) => same(d.to, who));
    if (!onTeam && !by) return refuse(403, 'not_delegated', 'the team has not asked you to sign this demo off');
    const note = text(input.seen, 2_000);
    if (!note) return invalid('seen must say what you did and saw, in at most 2000 characters');
    const link = text(input.link ?? '', 500);
    if (link === null || (link && !/^https:\/\/\S+$/.test(link))) return invalid('link must be an https address');
    const state = now()!;
    if (!state.interactive) return refuse(409, 'demo_needs_no_sign_off', 'this demo turns green when its own checks pass');
    if (state.state === 'done') return { status: 200, body: { demo: state, sign_off: state.signed_off } };
    if (!state.try_it) return refuse(409, 'demo_not_ready', `this demo is not ready to try: ${state.reason ?? 'its work has not started'}`);
    if (input.checked !== undefined && input.checked !== state.try_it.checked) return refuse(409, 'demo_changed', 'this demo was worked on and checked again since you opened it, so please try it once more');
    const commit = current().checks.find((c) => c.map === map.mapId && c.demo === demo!.id)?.commit;
    if (input.right !== undefined && typeof input.right !== 'boolean') return invalid('right must be true, or false when the demo does not do what it should');
    const right = input.right !== false;
    const made = store.signOff(id, {
      map: map.mapId, revision: map.revision, demo: demo!.id, kind: right ? 'signed' : 'not-right', by: who, note,
      ...(onTeam ? {} : { delegation: by!.id }), ...(link ? { link } : {}), ...(commit ? { commit } : {}),
    });
    return { status: 201, body: { demo: now(), sign_off: made, ...await told({ id: made.id, demo: demo!.id, change: right ? 'signed-off' : 'not-right', note }) } };
  }

  // The rest is the team's own.
  if (!onTeam) return refuse(403, 'team_only', 'only someone on the product team can do this');
  // For when she could not be told: by somebody the factory lets start her, or once she is back.
  if (action === 'tell-flo') return { status: 200, body: await told({ id: randomUUID(), change: 'asked', note: 'Somebody on the team asked you to look at this map.' }) };
  if (action === 'withdraw') {
    const note = text(input.reason, 2_000);
    if (!note) return invalid('reason must say why, in at most 2000 characters');
    if (!now()!.signed_off && !now()!.not_right) return refuse(409, 'demo_not_signed_off', 'this demo has no answer to take back');
    const back = store.signOff(id, { map: map.mapId, revision: map.revision, demo: demo!.id, kind: 'withdrawn', by: who, note });
    return { status: 200, body: { demo: now(), ...await told({ id: back.id, demo: demo!.id, change: 'taken-back', note }) } };
  }
  if (action === 'interaction') {
    const own = text(input.text ?? '', 2_000);
    if (own === null) return invalid('text must be at most 2000 characters');
    store.interaction(id, { map: map.mapId, demo: demo!.id, text: own, by: who.id });
    return { status: 200, body: { demo: now() } };
  }
  if (action === 'delegations') {
    if (input.demo !== undefined && !demo) return invalid('demo must be the id of a demo on this map, or be left out for every demo');
    if (demo && !demo.interactive) return refuse(409, 'demo_needs_no_sign_off', 'this demo turns green when its own checks pass');
    const to = (input.to && typeof input.to === 'object' ? input.to : {}) as Record<string, unknown>;
    if (to.kind === 'agent' ? !agents.includes(String(to.id)) : to.kind !== 'person' || typeof to.id !== 'string' || !PERSON.test(to.id)) {
      return invalid(`to must be a person, by the name they sign in with, or an agent: ${agents.join(', ')}`);
    }
    const known = new Set(store.get(id).delegations);
    const already = demo && delegationsFor(current(), map.mapId, demo.id).find((d) => d.demo !== undefined && same(d.to, { kind: to.kind as Signer['kind'], id: to.id as string }));
    if (already) return { status: 201, body: { delegation: already } };
    const made = store.delegate(id, { map: map.mapId, ...(demo ? { demo: demo.id } : {}), to: { kind: to.kind as Signer['kind'], id: to.id as string }, by: who.id });
    const waits = !known.has(made) && to.kind === 'agent' && progress().demos.some((d) => d.try_it && (!demo || d.demo === demo.id));
    return { status: 201, body: { delegation: made, ...(waits ? await told({ id: made.id, ...(demo ? { demo: demo.id } : {}), change: 'delegated', note: `${made.to.id} may sign it off for the team` }) : {}) } };
  }
  const end = /^delegations\/([^/]+)\/end$/.exec(action);
  if (end) {
    // It may have been given on an earlier map; it ends there and here.
    const given = current().delegations.some((d) => d.id === end[1] && d.map === map.mapId) ? store.get(id).delegations.find((d) => d.id === end[1]) : undefined;
    const ended = given ? store.endDelegation(id, given.map, given.id, who.id) : null;
    return ended ? { status: 200, body: { delegation: ended } } : refuse(404, 'delegation_not_found');
  }
  return refuse(404, 'not_found');
}
