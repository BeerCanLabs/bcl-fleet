// Archie proposes epics and an epic map from a PRD, then sends the packet for team approval.
// Deterministic given a structured PRD: no model in the loop. Never marks a proposal approved.

import { stringify } from 'yaml';
import { renderMarkdown, renderSvg } from '../epicmap/render.ts';
import { checkEpicMap, type EpicMap, type Slice } from '../epicmap/validate.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { hashContent, hashEpicMap, hashMarkdown, type ContentHashes } from '../approval/content.ts';
import { epicItemId, mapItemId } from './gate.ts';
import { parseGroomingItem } from './item.ts';
import { parsePrd, type Prd, type PrdCapability, type PrdOutcome } from './prd.ts';
import { GROOMING_ROLES, type GroomingRole } from './roles.ts';
import { viewForRole, type RoleView } from './view.ts';

export interface ProposedStory {
  ref: string;
  title: string;
  goal: string;
  slice: string;
  demo_line: string;
  user_facing: boolean;
  depends_on: string[];
  design?: string;
  architecture?: string;
  security?: string;
  testability?: string;
}

export interface ProposedEpic {
  number: number;
  title: string;
  markdown: string;
  stories: ProposedStory[];
}

export interface ProposedMap {
  epic_number: number;
  yaml: string;
  svg: string;
  md: string;
}

export interface Proposal {
  status: 'proposed';
  prd_title: string;
  product: string;
  initiative: { title: string; epics: number[] } | null;
  epics: ProposedEpic[];
  maps: ProposedMap[];
  sent_to: GroomingRole[];
  packet: string;
}

export class ProposeError extends Error {
  readonly code: 'prd_invalid' | 'secret_rejected' | 'map_invalid';
  constructor(code: ProposeError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const SLICE_ID = /^[A-Za-z0-9]{1,5}$/;
const MAP_TEXT = /^[^"<>&\r\n|\\]+$/;

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function sliceIdFor(cap: PrdCapability, index: number, used: Set<string>): string {
  const compact = cap.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 5);
  if (SLICE_ID.test(compact) && !used.has(compact)) return compact;
  for (let n = 0; n < 26; n++) {
    const letter = String.fromCharCode(65 + ((index + n) % 26));
    if (!used.has(letter)) return letter;
  }
  return `S${index + 1}`.slice(0, 5);
}

function safeMapText(value: string, fallback: string): string {
  const trimmed = value.replace(/["<>&\r\n|\\]/g, ' ').replace(/\s+/g, ' ').trim();
  if (trimmed.length >= 3 && MAP_TEXT.test(trimmed)) return trimmed.slice(0, 200);
  return fallback;
}

function capabilityPhases(caps: PrdCapability[]): Map<string, number> {
  const byId = new Map(caps.map((c) => [c.id, c]));
  const phase = new Map<string, number>();
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): number => {
    const known = phase.get(id);
    if (known !== undefined) return known;
    if (state.get(id) === 'visiting') throw new ProposeError('prd_invalid', `capability ${id} is in a dependency cycle`);
    state.set(id, 'visiting');
    const cap = byId.get(id);
    let p = 1;
    for (const dep of cap?.depends_on ?? []) p = Math.max(p, visit(dep) + 1);
    state.set(id, 'done');
    phase.set(id, p);
    return p;
  };
  for (const cap of caps) visit(cap.id);
  return phase;
}

function workingLine(slices: Slice[]): string {
  const lines = slices.map((s) => s.demo_line);
  const joined = lines.join('; ');
  const text = joined.length >= 10 ? joined : `The team can see: ${joined}`;
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

/**
 * The version an item with this content has. The portal answers from the versions it keeps, so new content gets a new
 * version; without it every item is version 1.
 */
export type VersionOf = (itemId: string, content: ContentHashes) => number;

/** An epic's approval covers its document and the details of its stories, which the breakdown is made from. */
export function epicHashes(epic: Pick<ProposedEpic, 'markdown' | 'stories'>): ContentHashes {
  const documentHash = hashMarkdown(epic.markdown);
  return { contentHash: hashContent({ document: documentHash, stories: epic.stories }), documentHash };
}

function epicMarkdown(opts: {
  version: number;
  number: number;
  product: string;
  title: string;
  outcome: string;
  success_measure: string;
  scope_in: string[];
  scope_out: string[];
  stories: ProposedStory[];
  why: string;
}): string {
  const storyRefs = opts.stories.map((s) => yamlQuote(s.ref)).join(', ');
  const inScope = opts.scope_in.map(yamlQuote).join(', ');
  const outScope = opts.scope_out.map(yamlQuote).join(', ');
  const storyLines = opts.stories.map((s) => `- ${s.ref} ${s.title}`).join('\n');
  const outLines = opts.scope_out.length ? opts.scope_out.map((s) => `- ${s}`).join('\n') : '- (none listed)';
  return `---
kind: epic
template: epic-v1
version: ${opts.version}
number: ${opts.number}
product: ${yamlQuote(opts.product)}
title: ${yamlQuote(opts.title)}
outcome: ${yamlQuote(opts.outcome)}
success_measure: ${yamlQuote(opts.success_measure)}
scope:
  in: [${inScope}]
  out: [${outScope}]
stories: [${storyRefs}]
epic_map: "docs/epic-maps/epic-${opts.number}.yaml"
lenses:
  product: ${yamlQuote(opts.why)}
  design: ${yamlQuote(opts.stories.some((s) => s.user_facing) ? 'See the demo lines on the proposed epic map.' : 'No user-facing change.')}
  architecture: ${yamlQuote(opts.stories.map((s) => s.architecture).filter(Boolean).join(' ') || 'See the proposed stories.')}
  security: ${yamlQuote(opts.stories.map((s) => s.security).filter(Boolean).join(' ') || 'No security impact listed.')}
  testability: ${yamlQuote(opts.stories.map((s) => s.testability).filter(Boolean).join(' ') || 'Each demo line is verified when the slice is shown.')}
signatures: []
---

# Epic: ${opts.title}

**Outcome:** ${opts.outcome}
**Success measure:** ${opts.success_measure}

## Epic map

The map is \`docs/epic-maps/epic-${opts.number}.yaml\`. Status: proposed. Sent to the product team for approval.

## Stories
${storyLines}

## Out of scope
${outLines}

## Signatures (epic version ${opts.version})
| Role | Lenses | Signer | Signed |
|---|---|---|---|
| Product owner | product | | |
`;
}

function buildMap(opts: {
  version: number;
  epicNumber: number;
  title: string;
  repo?: string;
  stories: ProposedStory[];
  caps: PrdCapability[];
  sliceIds: Map<string, string>;
}): EpicMap {
  const phasesByCap = capabilityPhases(opts.caps);
  const slices: Slice[] = opts.caps.map((cap, i) => {
    const id = opts.sliceIds.get(cap.id)!;
    const story = opts.stories[i]!;
    return {
      id,
      demo: 0,
      name: safeMapText(cap.title, `Slice ${id}`).slice(0, 48),
      phase: phasesByCap.get(cap.id)!,
      stories: [story.ref],
      demo_line: safeMapText(cap.demo_line, `the team can see ${cap.title}`).slice(0, 200),
      depends_on: cap.depends_on.map((d) => opts.sliceIds.get(d)!),
    };
  });
  const ordered = [...slices].sort((a, b) => a.phase - b.phase || a.id.localeCompare(b.id));
  ordered.forEach((s, i) => { s.demo = i + 1; });
  const phaseNums = [...new Set(ordered.map((s) => s.phase))].sort((a, b) => a - b);
  const map: EpicMap = {
    kind: 'epic-map',
    template: 'epic-map-v1',
    version: opts.version,
    epic: { number: opts.epicNumber, title: opts.title, ...(opts.repo ? { repo: opts.repo } : {}) },
    stories: opts.stories.map((s) => s.ref),
    phases: phaseNums.map((phase) => ({
      phase,
      working: workingLine(ordered.filter((s) => s.phase === phase)),
    })),
    slices: ordered,
    shared_contract: [],
  };
  const checked = checkEpicMap(map, map.stories);
  if (!checked.ok) throw new ProposeError('map_invalid', checked.errors.join('; '));
  return map;
}

function packetFor(proposal: Omit<Proposal, 'packet'>): string {
  const lines = [
    'FLEET-PROPOSAL v1',
    'status: proposed',
    `prd: ${proposal.prd_title}`,
    `product: ${proposal.product}`,
    `sent_to: ${proposal.sent_to.join(', ')}`,
    `initiative: ${proposal.initiative ? proposal.initiative.title : 'none'}`,
    `epics: ${proposal.epics.map((e) => `#${e.number}`).join(', ')}`,
    `maps: ${proposal.maps.map((m) => `epic-${m.epic_number}`).join(', ')}`,
    '',
    'Archie proposes these epics and epic maps for the product team\'s approval.',
    'Nothing is approved yet. Review each item in your role view.',
  ];
  return lines.join('\n');
}

function proposeOutcome(prd: Prd, outcome: PrdOutcome, nextNumber: { value: number }, versionOf: VersionOf): { epic: ProposedEpic; map: ProposedMap } {
  const epicNumber = nextNumber.value++;
  const used = new Set<string>();
  const sliceIds = new Map<string, string>();
  outcome.capabilities.forEach((cap, i) => {
    const id = sliceIdFor(cap, i, used);
    used.add(id);
    sliceIds.set(cap.id, id);
  });
  const stories: ProposedStory[] = outcome.capabilities.map((cap) => {
    const ref = `#${nextNumber.value++}`;
    return {
      ref,
      title: cap.title,
      goal: cap.story,
      slice: sliceIds.get(cap.id)!,
      demo_line: cap.demo_line,
      user_facing: cap.user_facing,
      depends_on: cap.depends_on.map((d) => sliceIds.get(d)!),
      design: cap.design,
      architecture: cap.architecture,
      security: cap.security,
      testability: cap.testability,
    };
  });
  const scopeIn = prd.scope.in.length ? prd.scope.in : outcome.capabilities.map((c) => c.title);
  const markdownAt = (version: number) => epicMarkdown({
    version,
    number: epicNumber,
    product: prd.product,
    title: outcome.title,
    outcome: outcome.outcome,
    success_measure: outcome.success_measure,
    scope_in: scopeIn,
    scope_out: prd.scope.out,
    stories,
    why: outcome.why ?? `Proposed from PRD: ${prd.title}`,
  });
  const mapAt = (version: number) => buildMap({
    version,
    epicNumber,
    title: outcome.title,
    repo: prd.repo,
    stories,
    caps: outcome.capabilities,
    sliceIds,
  });
  const markdown = markdownAt(versionOf(epicItemId(epicNumber), epicHashes({ markdown: markdownAt(1), stories })));
  const map = mapAt(versionOf(mapItemId(epicNumber), { contentHash: hashEpicMap(mapAt(1)) }));
  const yaml = stringify(map);
  return {
    epic: { number: epicNumber, title: outcome.title, markdown, stories },
    map: { epic_number: epicNumber, yaml, svg: renderSvg(map), md: renderMarkdown(map, `epic-${epicNumber}.svg`) },
  };
}

export function proposeFromPrd(text: string, opts: { start_number?: number; versionOf?: VersionOf } = {}): Proposal {
  let prd: Prd;
  try {
    prd = parsePrd(text);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'secret_rejected') throw new ProposeError('secret_rejected', (err as Error).message);
    const message = (err as Error).message.replace(/^prd_invalid:\s*/, '');
    throw new ProposeError('prd_invalid', message);
  }
  const nextNumber = { value: opts.start_number && opts.start_number >= 1 ? opts.start_number : 1 };
  const built = prd.outcomes.map((outcome) => proposeOutcome(prd, outcome, nextNumber, opts.versionOf ?? (() => 1)));
  const draft = {
    status: 'proposed' as const,
    prd_title: prd.title,
    product: prd.product,
    initiative: built.length >= 2 ? { title: prd.title, epics: built.map((b) => b.epic.number) } : null,
    epics: built.map((b) => b.epic),
    maps: built.map((b) => b.map),
    sent_to: [...GROOMING_ROLES],
  };
  const proposal: Proposal = { ...draft, packet: packetFor(draft) };
  try {
    assertNoSecrets(proposal);
  } catch (err) {
    throw new ProposeError('secret_rejected', err instanceof Error ? err.message : 'secret_rejected');
  }
  return proposal;
}

export interface PresentedView {
  role: GroomingRole;
  item: string;
  level: string;
  text: string;
  view: RoleView;
}

export function presentProposal(proposal: Proposal, role?: GroomingRole): PresentedView[] {
  const roles = role ? [role] : [...GROOMING_ROLES];
  const items = [
    ...proposal.epics.map((e) => e.markdown),
    ...proposal.maps.map((m) => m.yaml),
  ];
  const views: PresentedView[] = [];
  for (const text of items) {
    const item = parseGroomingItem(text);
    for (const r of roles) {
      const view = viewForRole(item, r);
      views.push({ role: r, item: item.id, level: item.level, text: view.text, view });
    }
  }
  return views;
}

export function formatProposal(proposal: Proposal, role?: GroomingRole): string {
  const parts = [proposal.packet];
  if (proposal.initiative) {
    parts.push(`Initiative (informational): ${proposal.initiative.title}\nEpics: ${proposal.initiative.epics.map((n) => `#${n}`).join(', ')}`);
  }
  for (const epic of proposal.epics) {
    parts.push(`----- proposed epic #${epic.number}: ${epic.title} -----\n${epic.markdown.trim()}`);
  }
  for (const map of proposal.maps) {
    parts.push(`----- proposed epic map for #${map.epic_number} -----\n${map.yaml.trim()}`);
  }
  for (const view of presentProposal(proposal, role)) {
    parts.push(`===== ${view.role} view of ${view.level} ${view.item} =====\n${view.text}`);
  }
  return parts.join('\n\n');
}
