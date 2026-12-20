// Turn Archie's YAML epic maps into the JSON the map design system renders.
// Headings stay Phase. Initiative maps keep epic_map links so a click opens that epic.

import { parseEpicMap, type EpicMap, type Slice } from '../epicmap/validate.ts';
import { validateMap } from '../../../packages/map-design-system/src/validate.ts';
import type { Proposal, ProposedEpic } from '../grooming/propose.ts';
import type { Prd } from '../grooming/prd.ts';

export interface DesignEpicMap {
  kind: 'epic-map';
  template: 'epic-map-v3';
  version: number;
  epic: { id: string; number: number; repo?: string; title: string; outcome: string };
  approval: { required: true; state: 'draft' };
  lanes: Array<{ id: string; kind: 'slice' | 'merge'; name: string; span?: [number, number]; span_label?: string }>;
  phases: Array<{ phase: number; working: string }>;
  demos: Array<{
    id: string;
    demo: number;
    name: string;
    lane_id: string;
    phase: number;
    demo_line: string;
    observable: string;
    value_statement: string;
    stories: string[];
    status: 'draft';
    actions: Array<{ id: string; summary: string; driver: string; execution: 'INTERACTIVE' }>;
  }>;
  edges: Array<{ from: string; to: string; label: string; intent: string }>;
}

export interface DesignInitiativeMap {
  kind: 'initiative-map';
  template: 'initiative-map-v1';
  version: number;
  initiative: { id: string; title: string; summary: string };
  approval: { required: false };
  layers: Array<{ layer: number; summary: string }>;
  tracks: Array<{ id: string; kind: 'track'; name: string }>;
  epics: Array<{
    id: string;
    title: string;
    track_id: string;
    layer: number;
    summary: string;
    kind: 'epic';
    number: number;
    child_issues: string[];
    epic_map: string;
    approval_state: 'draft';
  }>;
  edges: Array<{ from: string; to: string; label: string; intent: string }>;
}

export class MapDraftError extends Error {
  readonly code = 'map_invalid';
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`map_invalid: ${errors.join('; ')}`);
    this.errors = errors;
  }
}

function phaseWorking(phase: number, working: string): string {
  const text = working.replace(new RegExp(`^(?:Layer|Phase)\\s+${phase}\\s*(?:delivers)?:\\s*`, 'i'), '').trim();
  return `Phase ${phase} delivers: ${text || working}`;
}

function feedingSpan(slice: Slice, lanes: Array<{ id: string }>): [number, number] | undefined {
  const indexes = slice.depends_on
    .map((id) => lanes.findIndex((lane) => lane.id === id) + 1)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  if (indexes.length < 2) return undefined;
  return [indexes[0]!, indexes[indexes.length - 1]!];
}

export function epicMapJson(opts: {
  yaml: string;
  epic: ProposedEpic;
  outcome: string;
  repo?: string;
  productId: string;
}): DesignEpicMap {
  const parsed: EpicMap = parseEpicMap(opts.yaml);
  const ordered = [...parsed.slices].sort((a, b) => a.demo - b.demo);
  const lanes: DesignEpicMap['lanes'] = ordered.map((slice) => ({
    id: slice.id,
    kind: 'slice',
    name: slice.name,
  }));
  for (const slice of ordered) {
    const span = feedingSpan(slice, lanes);
    if (!span) continue;
    const lane = lanes.find((item) => item.id === slice.id);
    if (!lane) continue;
    lane.kind = 'merge';
    lane.span = span;
    lane.span_label = `Joins ${slice.depends_on.join(', ')}`;
  }
  const map: DesignEpicMap = {
    kind: 'epic-map',
    template: 'epic-map-v3',
    version: parsed.version || 1,
    epic: {
      id: `${opts.productId}-${parsed.epic.number}`,
      number: parsed.epic.number,
      ...(opts.repo || parsed.epic.repo ? { repo: opts.repo ?? parsed.epic.repo } : {}),
      title: parsed.epic.title,
      outcome: opts.outcome,
    },
    approval: { required: true, state: 'draft' },
    lanes,
    phases: parsed.phases.map((phase) => ({
      phase: phase.phase,
      working: phaseWorking(phase.phase, phase.working),
    })),
    demos: ordered.map((slice) => ({
      id: slice.id,
      demo: slice.demo,
      name: slice.name,
      lane_id: slice.id,
      phase: slice.phase,
      demo_line: slice.demo_line,
      observable: slice.demo_line,
      value_statement: opts.epic.stories.find((story) => story.slice === slice.id)?.goal ?? slice.demo_line,
      stories: slice.stories,
      status: 'draft',
      actions: [{
        id: `${slice.id}-demo`,
        summary: `Show that ${slice.demo_line}`,
        driver: 'human-driven',
        execution: 'INTERACTIVE',
      }],
    })),
    edges: ordered.flatMap((slice) => slice.depends_on.map((dep) => {
      const prior = ordered.find((item) => item.id === dep);
      return {
        from: dep,
        to: slice.id,
        label: prior?.name ?? dep,
        intent: `${slice.name} starts after ${prior?.name ?? dep} is demonstrated.`,
      };
    })),
  };
  const checked = validateMap(map);
  if (!checked.ok) throw new MapDraftError(checked.errors);
  return map;
}

export function initiativeMapJson(opts: {
  productId: string;
  title: string;
  summary: string;
  epics: ProposedEpic[];
  maps: DesignEpicMap[];
}): DesignInitiativeMap {
  const tracks = opts.epics.map((epic) => ({
    id: `epic-${epic.number}`,
    kind: 'track' as const,
    name: epic.title,
  }));
  const map: DesignInitiativeMap = {
    kind: 'initiative-map',
    template: 'initiative-map-v1',
    version: 1,
    initiative: {
      id: `${opts.productId}-initiative`,
      title: opts.title,
      summary: opts.summary,
    },
    approval: { required: false },
    layers: [{
      layer: 1,
      summary: `Phase 1: ${opts.epics.map((epic) => epic.title).join('; ')}.`,
    }],
    tracks,
    epics: opts.epics.map((epic, i) => ({
      id: tracks[i]!.id,
      title: epic.title,
      track_id: tracks[i]!.id,
      layer: 1,
      summary: opts.maps[i]?.epic.outcome ?? epic.title,
      kind: 'epic',
      number: epic.number,
      child_issues: epic.stories.map((story) => story.ref),
      epic_map: `epic-${epic.number}.json`,
      approval_state: 'draft',
    })),
    edges: [],
  };
  const checked = validateMap(map);
  if (!checked.ok) throw new MapDraftError(checked.errors);
  return map;
}

export function designMapsFromProposal(proposal: Proposal, prd: Prd): {
  initiative: DesignInitiativeMap | null;
  maps: DesignEpicMap[];
} {
  const maps = proposal.maps.map((proposed, i) => {
    const epic = proposal.epics[i]!;
    const outcome = prd.outcomes.find((item) => item.title === epic.title)?.outcome ?? epic.title;
    return epicMapJson({
      yaml: proposed.yaml,
      epic,
      outcome,
      repo: prd.repo,
      productId: prd.product,
    });
  });
  const initiative = proposal.initiative
    ? initiativeMapJson({
      productId: prd.product,
      title: proposal.initiative.title,
      summary: prd.outcomes.map((outcome) => outcome.outcome).join(' '),
      epics: proposal.epics,
      maps,
    })
    : null;
  return { initiative, maps };
}
