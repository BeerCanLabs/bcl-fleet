// What each demo of an approved epic map has come to: done, in progress, waiting (on whom and why) or not started
// (docs/map-progress.md). Worked out from what was recorded, by fixed rules, when somebody looks. The approved map itself
// is never changed.

import { normalizeMap } from '../../../packages/map-design-system/src/model.ts';
import { storyName } from '../stories/plan.ts';
import type { StoryRecord } from '../stories/board.ts';

/** What an earlier version of Flo's tool said comes next: it names a button that is gone. The last sentence can be cut off. */
const OLD_WAY = /\s*(?:[^.]*press Tell[^.]*|Then, on the map's page in the Product Portal[^.]*|Nothing has to be pressed after that[^.]*)(?:\.|$)/gi;
/** What Flo said, with what is done now in place of that. */
export function withoutOldWay(said: string): string {
  const rest = said.replace(OLD_WAY, '').trim();
  return rest === said.trim() ? said : `${rest} When it is settled, write to Flo on the map's page.`.trim();
}

/** A story's place on an approved map. */
export interface StoryLink {
  story: string; map: string; demo: string;
  /** It got this place while it ran on a demo that was changed: why that round is its last before it starts here like a new story. */
  ends?: string;
}

/** A story on a demo that is changed or gone on `now`, the map of the epic that counts. */
export interface LeftBehind extends StoryLink { now: string; reason: string }

/** When a demo last got a story or lost one. */
export interface DemoChange { map: string; demo: string; at: string }

/** Whom a story waits for and why, as Flo reported it. */
export interface StoryWait { story: string; on: string; reason: string; since: string }

/** Why a Ready story has not started, from the last time Flo asked. */
export interface StoryHold { story: string; reason: string; since: string }

/** The demo's own checks, run once its stories were done. */
export interface DemoCheck { map: string; demo: string; passed: boolean; commit: string; evidence: string; at: string; /** Where the product ran then. */ address?: string; /** When they last failed. */ failedAt?: string }

export interface Signer { kind: 'person' | 'agent'; id: string }

/** Somebody took the interactive part of a demo and says it is right, or the team took that back. Only ever added to. */
export interface SignOff {
  id: string; map: string; revision: number; demo: string;
  /** `not-right`: tried, and it does not do what it should. */
  kind: 'signed' | 'withdrawn' | 'not-right';
  by: Signer;
  /** For the team: directly, or because this delegation named them. */
  delegation?: string;
  at: string;
  /** What was seen, or why it was taken back. */
  note: string;
  link?: string;
  commit?: string;
  /** The earlier map it was given on, when the demo is the same on this one. Worked out, never stored. */
  signed_on?: string;
}

/** The team lets somebody else sign off: for one demo, or without `demo` for every demo of the map. */
export interface Delegation { id: string; map: string; demo?: string; to: Signer; by: string; at: string; endedAt?: string; endedBy?: string }

/** What the team says the interaction of a demo is, when it is not what the map's steps say. */
export interface Interaction { map: string; demo: string; text: string; by: string; at: string }

export interface ProgressRecords {
  links: StoryLink[];
  changes: DemoChange[];
  waits: StoryWait[];
  holds: StoryHold[];
  checks: DemoCheck[];
  signOffs: SignOff[];
  delegations: Delegation[];
  interactions: Interaction[];
  /** Stories that will not be built. One counts again once it is Ready or Done. */
  dropped: Array<{ story: string; at: string }>;
  /** Worked out, never stored (changed-map.ts). */
  left?: LeftBehind[];
}

/** Who may sign a demo off for the team now. */
export function delegationsFor(records: ProgressRecords, map: string, demo: string): Delegation[] {
  return records.delegations.filter((d) => !d.endedAt && d.map === map && (d.demo === undefined || d.demo === demo));
}

export type DemoState = 'not_started' | 'in_progress' | 'waiting' | 'done';

export interface DemoProgress {
  demo: string;
  name: string;
  interactive: boolean;
  state: DemoState;
  waiting_on?: string;
  reason?: string;
  since?: string;
  stories: Array<{ story: string; state: 'not_started' | StoryRecord['state'] }>;
  /** It is different from the demo its stories were for, and has none yet. */
  changed?: true;
  /** Its stories are done and nobody has said yet whether the demo's own checks pass. */
  to_check?: true;
  /** For an interactive demo that is ready to try: what to do, and who may do it besides the team. */
  try_it?: { steps: string[]; delegates: Signer[]; /** Which check it is about, sent back with a sign-off. */ checked: string; /** Where the product runs (https), when Flo knew it. */ address?: string };
  signed_off?: SignOff;
  /** Somebody tried it since its last check, and it is not right. */
  not_right?: SignOff;
}

export interface MapDemo { id: string; name: string; interactive: boolean; needs: string[]; steps: string[] }

/** The demos of an epic map, each with the demos it needs and the steps a person takes in it. */
export function demosOf(data: unknown): MapDemo[] {
  const map = normalizeMap(data);
  return map.cards.filter((c) => c.kind === 'demo').map((c) => ({
    id: c.id, name: c.title, interactive: c.execution !== 'DETERMINISTIC',
    needs: map.edges.filter((e) => e.to === c.id).map((e) => e.from),
    steps: (c.actions ?? []).filter((a) => a.execution !== 'DETERMINISTIC' && a.summary).map((a) => a.summary!),
  }));
}

export const mapTitle = (data: unknown): string => normalizeMap(data).title;

/** The team is told by this name; it is the reader. */
export const YOUR_TEAM = 'your team';

/** `needs`: what the demos it needs have come to. */
function demoProgress(mapId: string, demo: MapDemo, needs: DemoProgress[], stories: StoryRecord[], records: ProgressRecords): DemoProgress {
  const links = records.links.filter((l) => l.map === mapId && l.demo === demo.id);
  const known = new Map(stories.map((s) => [s.story, s]));
  const base = {
    demo: demo.id, name: demo.name, interactive: demo.interactive,
    stories: links.map((l) => ({ story: l.story, state: known.get(l.story)?.state ?? ('not_started' as const) })),
  };
  const open = links.filter((l) => known.get(l.story)?.state !== 'done');

  // Somebody can act on it: said before anything else, also when other stories of the demo go on.
  const waits = open.flatMap((l): StoryWait[] => {
    const said = records.waits.find((w) => w.story === l.story);
    const s = known.get(l.story);
    if (said) return [said];
    return s?.state === 'stopped' ? [{ story: l.story, on: 'the product owner', reason: s.reason ?? 'A budget is spent.', since: s.updatedAt }] : [];
  }).sort((a, b) => a.since.localeCompare(b.since));
  if (waits.length) {
    const w = waits[0]!;
    const more = waits.length > 1 ? ` (${waits.length} stories wait)` : '';
    return { ...base, state: 'waiting', waiting_on: w.on, reason: `${storyName(w.story)}: ${withoutOldWay(w.reason)}${more}`, since: w.since };
  }

  if (open.length) {
    const started = links.map((l) => known.get(l.story)).filter((s): s is StoryRecord => Boolean(s));
    const running = started.filter((s) => s.state === 'running');
    if (running.length) return { ...base, state: 'in_progress', since: running.map((s) => s.startedAt).sort()[0]! };
    const holds = open.flatMap((l) => records.holds.filter((h) => h.story === l.story));
    if (holds.length) return { ...base, state: 'waiting', waiting_on: 'other work', reason: `${storyName(holds[0]!.story)} ${holds[0]!.reason}`, since: holds[0]!.since };
    const back = started.filter((s) => s.state === 'released');
    if (back.length) return { ...base, state: 'waiting', waiting_on: 'Flo', reason: `${storyName(back[0]!.story)} is open and not being worked on`, since: back[0]!.updatedAt };
    // Some of its stories are done and the others are not Ready.
    if (started.length) return { ...base, state: 'waiting', waiting_on: 'Flo', reason: `${storyName(open[0]!.story)} is not Ready yet`, since: started.map((s) => s.updatedAt).sort().at(-1)! };
    return { ...base, state: 'not_started' };
  }

  const check = records.checks.find((c) => c.map === mapId && c.demo === demo.id);
  if (!links.length) {
    // The stories of what it was before do not count for it, and it is not a demo that only shows what others built.
    const old = (records.left ?? []).filter((l) => l.now === mapId && l.demo === demo.id);
    if (old.length) return { ...base, state: 'not_started', changed: true, reason: `The team changed this demo, and no story is linked to it as it is now. Before the change it had ${old.map((l) => storyName(l.story)).join(', ')}.` };
    // It only shows what others built, so it comes after them, and is checked again when they were.
    if (needs.some((n) => n.state !== 'done')) return { ...base, state: 'not_started' };
    if (!check) return needs.length ? { ...base, state: 'not_started', to_check: true } : { ...base, state: 'not_started' };
  }
  // A check counts for the work it saw: a story finished, added or taken away since asks for a new one.
  const changed = [...records.changes.filter((c) => c.map === mapId && c.demo === demo.id).map((c) => c.at), ...links.map((l) => known.get(l.story)!.updatedAt),
    ...(links.length ? [] : needs.flatMap((n) => records.checks.filter((c) => c.map === mapId && c.demo === n.demo).map((c) => c.at)))].sort().at(-1);
  if (!check || (changed !== undefined && check.at < changed)) {
    return { ...base, state: 'in_progress', reason: 'Its stories are done. Its own checks have not been run on them yet.', since: changed!, to_check: true };
  }
  if (!check.passed) return { ...base, state: 'in_progress', reason: `Its own checks failed: ${check.evidence}`, since: check.at };
  if (demo.interactive) {
    // A sign-off, like a check, counts for the work it was about. Checks that failed since mean that work was not right.
    const last = records.signOffs.filter((x) => x.map === mapId && x.demo === demo.id).at(-1);
    if (last?.kind === 'signed' && (changed === undefined || last.at >= changed) && !(check.failedAt && check.failedAt > last.at)) return { ...base, state: 'done', since: last.at, signed_off: last };
    // Tried after its last check: the work goes on until it is checked again.
    if (last?.kind === 'not-right' && last.at >= check.at) return { ...base, state: 'in_progress', reason: `Tried by ${last.by.id}, and it is not right yet: ${last.note}`, since: last.at, not_right: last };
    const own = records.interactions.find((x) => x.map === mapId && x.demo === demo.id)?.text;
    const delegates = delegationsFor(records, mapId, demo.id).map((d) => d.to);
    return {
      ...base, state: 'waiting', waiting_on: [YOUR_TEAM, ...new Set(delegates.map((d) => d.id))].join(' or '),
      reason: last?.kind === 'withdrawn' ? `The last answer was taken back: ${last.note}` : 'Ready to try.',
      since: last?.kind === 'withdrawn' && last.at > check.at ? last.at : check.at,
      try_it: { checked: check.at, steps: own ? [own] : demo.steps, delegates, ...(check.address ? { address: check.address } : {}) },
    };
  }
  return { ...base, state: 'done', since: check.at };
}

export interface MapProgress { map: string; revision: number; demos: DemoProgress[]; done: number; total: number }

function progressById(map: { mapId: string; data: unknown }, stories: StoryRecord[], records: ProgressRecords): Map<string, DemoProgress> {
  const demos = demosOf(map.data);
  const byId = new Map(demos.map((d) => [d.id, d]));
  const found = new Map<string, DemoProgress>();
  const visiting = new Set<string>();
  const visit = (d: MapDemo): void => {
    if (found.has(d.id) || visiting.has(d.id)) return;
    visiting.add(d.id);
    const needs = d.needs.flatMap((id) => { const n = byId.get(id); if (n) visit(n); const p = found.get(id); return p ? [p] : []; });
    found.set(d.id, demoProgress(map.mapId, d, needs, stories, records));
  };
  demos.forEach(visit);
  return new Map(demos.map((d) => [d.id, found.get(d.id)!]));
}

export function mapProgress(map: { mapId: string; revision: number; data: unknown }, stories: StoryRecord[], records: ProgressRecords): MapProgress {
  const demos = [...progressById(map, stories, records).values()];
  return { map: map.mapId, revision: map.revision, demos, done: demos.filter((d) => d.state === 'done').length, total: demos.length };
}

/** A map worked out once, to ask about many stories. */
export interface PlannedMap { mapId: string; demos: Map<string, DemoProgress>; needs: Map<string, string[]> }

export function planMap(map: { mapId: string; data: unknown }, stories: StoryRecord[], records: ProgressRecords): PlannedMap {
  return { mapId: map.mapId, demos: progressById(map, stories, records), needs: new Map(demosOf(map.data).map((d) => [d.id, d.needs])) };
}

/**
 * Why a story may not start yet: a demo its own demo needs is not green (process/phases.md). Null when it may, or when
 * the story has no place on an approved map. `noStories`: those of them that no story is linked to and that need nothing else first.
 */
export function neededDemoHold(story: string, maps: PlannedMap[], records: ProgressRecords): { reason: string; noStories: Array<{ map: string; demo: string }> } | null {
  const link = records.links.find((l) => l.story === story);
  const map = link && maps.find((m) => m.mapId === link.map);
  if (!map) return null;
  const { demos, needs } = map;
  const open = (needs.get(link.demo) ?? []).filter((id) => demos.has(id) && demos.get(id)!.state !== 'done');
  if (!open.length) return null;
  const reason = `waits for ${open.length === 1 ? 'the demo' : 'the demos'} ${open.map((id) => `"${demos.get(id)!.name}"`).join(', ')}, which ${open.length === 1 ? 'is' : 'are'} not green yet`;
  return { reason, noStories: open.filter((id) => !demos.get(id)!.stories.length && !needs.get(id)!.some((n) => demos.get(n)?.state !== 'done')).map((demo) => ({ map: link.map, demo })) };
}
