// Deterministic Epic Slice Map analyzer, validator, and GitHub-native renderer (skills/epic-map/skill.yaml).
// Groups stories into demonstrable slices, sizes epics in minimum sprints from dependency waves,
// validates invariants (partition, observability, acyclicity, secrets), and renders Mermaid + demo table.

import type { ProductConfig } from '../config/schema.ts';
import { DEFAULTS } from '../config/schema.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { DEMO_MEASURE, PLACEHOLDER, VAGUE, parseFrontMatter } from '../dor/validate.ts';

export type StoryStatus = 'planned' | 'ready' | 'in_progress' | 'done';
export type SliceStatus = 'done' | 'in_progress' | 'ready' | 'blocked';

export interface SliceSpec {
  id: string;
  title: string;
  demo: string;
  stories: string[];
  depends_on?: string[];
}

export interface StoryNode {
  id: string;
  title?: string;
  goal?: string;
  size_hours?: number;
  dependencies?: string[];
  status?: StoryStatus;
}

export interface EpicSpec {
  product?: string;
  title: string;
  outcome?: string;
  stories: string[];
  slices: SliceSpec[];
}

export interface EpicMapInput {
  epic: EpicSpec;
  stories?: StoryNode[];
}

export interface ResolvedSlice {
  id: string;
  title: string;
  demo: string;
  stories: string[];
  depends_on: string[];
  visual_depends_on: string[];
  wave: number;
  remaining_wave: number | null;
  status: SliceStatus;
  size_hours: number;
  has_estimated_hours: boolean;
}

export interface EpicMapMarker {
  v: 1;
  epic_delivered: boolean;
  min_sprints: number;
  remaining_min_sprints: number;
  critical_chain: string[];
  ready_slices: string[];
  total_story_hours: number;
  slices: Array<{
    id: string;
    wave: number;
    remaining_wave: number | null;
    status: SliceStatus;
    stories: string[];
    depends_on: string[];
  }>;
}

export interface EpicMapResult {
  epic_delivered: boolean;
  min_sprints: number;
  remaining_min_sprints: number;
  critical_chain: string[];
  ready_slices: string[];
  total_story_hours: number;
  slices: ResolvedSlice[];
  mermaid: string;
  markdown: string;
  marker: EpicMapMarker;
  warnings: string[];
}

export type EpicMapErrorCode =
  | 'secret_rejected'
  | 'empty_epic'
  | 'invalid_slice'
  | 'unassigned_story'
  | 'duplicate_story_in_slices'
  | 'unknown_story'
  | 'unknown_slice_dependency'
  | 'story_cycle'
  | 'slice_cycle'
  | 'model_reply_invalid'
  | 'config_unavailable';

export class EpicMapError extends Error {
  readonly code: EpicMapErrorCode;
  readonly details: string[];

  constructor(code: EpicMapErrorCode, message: string, details: string[] = []) {
    super(`${code}: ${message}`);
    this.name = 'EpicMapError';
    this.code = code;
    this.details = details;
  }
}

const SLICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const VALID_STORY_STATUSES: readonly StoryStatus[] = ['planned', 'ready', 'in_progress', 'done'];

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function normalizeStoryRef(raw: string): string {
  return /^\s*([^\s(]+)/.exec(String(raw ?? ''))?.[1] ?? '';
}

export function parseDependencyRef(raw: string): { ref: string; stubbed: boolean; annotatedDone: boolean } {
  const ref = normalizeStoryRef(raw);
  const rest = String(raw ?? '').slice(String(raw ?? '').indexOf(ref) + ref.length).toLowerCase();
  return {
    ref,
    stubbed: /\bstub(bed)?\b/.test(rest),
    annotatedDone: /\b(merged|done|closed)\b/.test(rest),
  };
}

export function isObservableDemo(demo: string): { ok: boolean; vague: boolean; hasPlaceholder: boolean; mayBeUnobservable: boolean } {
  const trimmed = String(demo ?? '').trim();
  const hasPlaceholder = PLACEHOLDER.test(trimmed);
  if (hasPlaceholder || trimmed.length < 10) {
    return { ok: false, vague: false, hasPlaceholder, mayBeUnobservable: false };
  }
  const vague = VAGUE.test(trimmed) && !DEMO_MEASURE.test(trimmed.replace(VAGUE, ''));
  if (vague) {
    return { ok: false, vague: true, hasPlaceholder: false, mayBeUnobservable: false };
  }
  const mayBeUnobservable = !DEMO_MEASURE.test(trimmed);
  return { ok: true, vague: false, hasPlaceholder: false, mayBeUnobservable };
}

export function epicSpecFromMarkdown(markdown: string): EpicSpec {
  const header = parseFrontMatter(markdown);
  if (header.kind !== 'epic') {
    throw new EpicMapError('empty_epic', 'markdown front matter kind must be "epic"');
  }
  const title = typeof header.title === 'string' ? header.title : '';
  const product = typeof header.product === 'string' ? header.product : undefined;
  const outcome = typeof header.outcome === 'string' ? header.outcome : undefined;
  const stories = Array.isArray(header.stories) ? header.stories.map((s) => String(s ?? '')) : [];
  const rawSlices = Array.isArray(header.slices) ? header.slices : [];
  const slices: SliceSpec[] = rawSlices.map((s) => {
    if (!s || typeof s !== 'object') {
      throw new EpicMapError('invalid_slice', 'each slice entry must be an object');
    }
    const obj = s as Record<string, unknown>;
    return {
      id: typeof obj.id === 'string' ? obj.id : '',
      title: typeof obj.title === 'string' ? obj.title : '',
      demo: typeof obj.demo === 'string' ? obj.demo : '',
      stories: Array.isArray(obj.stories) ? obj.stories.map((ref) => String(ref ?? '')) : [],
      ...(Array.isArray(obj.depends_on) ? { depends_on: obj.depends_on.map((d) => String(d ?? '')) } : {}),
    };
  });
  return {
    ...(product ? { product } : {}),
    title,
    ...(outcome ? { outcome } : {}),
    stories,
    slices,
  };
}

export function storyNodeFromMarkdown(id: string, markdown: string, status: StoryStatus = 'planned'): StoryNode {
  const header = parseFrontMatter(markdown);
  if (header.kind !== 'story') {
    throw new EpicMapError('invalid_slice', `story ${id}: markdown front matter kind must be "story"`);
  }
  const normalizedId = normalizeStoryRef(id);
  if (!normalizedId) {
    throw new EpicMapError('invalid_slice', 'story id is required');
  }
  return {
    id: normalizedId,
    ...(typeof header.title === 'string' ? { title: header.title } : {}),
    ...(typeof header.goal === 'string' ? { goal: header.goal } : {}),
    ...(typeof header.size_hours === 'number' ? { size_hours: header.size_hours } : {}),
    ...(Array.isArray(header.dependencies) ? { dependencies: header.dependencies.map((d) => String(d ?? '')) } : {}),
    status,
  };
}

function detectCycle(nodes: string[], depsOf: (id: string) => string[]): string[] | null {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of depsOf(id)) {
      const st = state.get(dep);
      if (st === 1) {
        const idx = stack.indexOf(dep);
        return [...stack.slice(idx), dep].reverse();
      }
      if (!st) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const id of nodes) {
    if (!state.get(id)) {
      const found = visit(id);
      if (found) return found;
    }
  }
  return null;
}

function escapeMermaidLabel(text: string): string {
  return text
    .replace(/\r?\n/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, "'")
    .trim();
}

function escapeTableCell(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim();
}

function buildMermaidNodeIds(slices: ResolvedSlice[]): Map<string, string> {
  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const s of slices) {
    const base = `slice_${s.id.replace(/[^A-Za-z0-9_]/g, '_')}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    used.add(candidate);
    out.set(s.id, candidate);
  }
  return out;
}

function statusLabel(status: SliceStatus): string {
  switch (status) {
    case 'done':
      return 'Done';
    case 'in_progress':
      return 'In progress';
    case 'ready':
      return 'Ready';
    case 'blocked':
      return 'Blocked';
  }
}

export function analyzeEpicMap(input: EpicMapInput, config: ProductConfig = DEFAULTS): EpicMapResult {
  assertNoSecrets(input);

  if (!input || typeof input !== 'object' || !input.epic || typeof input.epic !== 'object') {
    throw new EpicMapError('empty_epic', 'epic input is required');
  }
  const { epic } = input;
  if (typeof epic.title !== 'string' || epic.title.trim().length < 3) {
    throw new EpicMapError('empty_epic', 'epic.title is required');
  }
  if (!Array.isArray(epic.stories) || epic.stories.length === 0) {
    throw new EpicMapError('empty_epic', 'epic.stories must contain at least one story');
  }
  if (!Array.isArray(epic.slices) || epic.slices.length === 0) {
    throw new EpicMapError('empty_epic', 'epic.slices must contain at least one slice');
  }

  const epicStoryRefs: string[] = [];
  const epicStorySet = new Set<string>();
  for (const raw of epic.stories) {
    const ref = normalizeStoryRef(raw);
    if (!ref) {
      throw new EpicMapError('invalid_slice', 'epic.stories contains an empty story ref');
    }
    if (epicStorySet.has(ref)) {
      throw new EpicMapError('duplicate_story_in_slices', `duplicate story ref in epic.stories: ${ref}`);
    }
    epicStorySet.add(ref);
    epicStoryRefs.push(ref);
  }

  const warnings: string[] = [];
  const sliceMap = new Map<string, SliceSpec>();
  const sliceOrder: string[] = [];
  const storyToSlice = new Map<string, string>();
  const unknownStories: string[] = [];
  const duplicateStories: string[] = [];

  for (const rawSlice of epic.slices) {
    if (!rawSlice || typeof rawSlice !== 'object') {
      throw new EpicMapError('invalid_slice', 'each slice must be an object');
    }
    const id = typeof rawSlice.id === 'string' ? rawSlice.id.trim() : '';
    if (!SLICE_ID_RE.test(id)) {
      throw new EpicMapError('invalid_slice', `slice id "${id}" must match ${SLICE_ID_RE.source}`);
    }
    if (sliceMap.has(id)) {
      throw new EpicMapError('invalid_slice', `duplicate slice id "${id}"`);
    }
    const title = typeof rawSlice.title === 'string' ? rawSlice.title.trim() : '';
    if (title.length < 3 || title.length > 80 || PLACEHOLDER.test(title)) {
      throw new EpicMapError('invalid_slice', `slice ${id}: title must be 3-80 characters without placeholders`);
    }
    const demo = typeof rawSlice.demo === 'string' ? rawSlice.demo.trim() : '';
    const demoCheck = isObservableDemo(demo);
    if (!demoCheck.ok) {
      const reason = demoCheck.hasPlaceholder
        ? 'contains unfilled placeholders'
        : demoCheck.vague
          ? '"demo" is vague; state an observable, demonstrable result'
          : '"demo" must be at least 10 characters';
      throw new EpicMapError('invalid_slice', `slice ${id}: ${reason}`);
    }
    if (demoCheck.mayBeUnobservable) {
      warnings.push(`slice ${id}: "demo" may not be observable; name what the product team sees at sprint review`);
    }
    if (!Array.isArray(rawSlice.stories) || rawSlice.stories.length === 0) {
      throw new EpicMapError('invalid_slice', `slice ${id}: must contain at least one story`);
    }

    const normalizedSliceStories: string[] = [];
    for (const rawRef of rawSlice.stories) {
      const ref = normalizeStoryRef(rawRef);
      if (!ref) {
        throw new EpicMapError('invalid_slice', `slice ${id}: contains an empty story ref`);
      }
      if (!epicStorySet.has(ref)) {
        unknownStories.push(ref);
      } else if (storyToSlice.has(ref)) {
        duplicateStories.push(ref);
      } else {
        storyToSlice.set(ref, id);
      }
      normalizedSliceStories.push(ref);
    }

    const explicitDeps = Array.isArray(rawSlice.depends_on)
      ? rawSlice.depends_on.map((d) => String(d ?? '').trim()).filter(Boolean)
      : [];

    sliceMap.set(id, {
      id,
      title,
      demo,
      stories: normalizedSliceStories,
      depends_on: explicitDeps,
    });
    sliceOrder.push(id);
  }

  if (unknownStories.length > 0) {
    const uniq = [...new Set(unknownStories)];
    throw new EpicMapError('unknown_story', `slice(s) reference unknown story ref(s): ${uniq.join(', ')}`, uniq);
  }
  if (duplicateStories.length > 0) {
    const uniq = [...new Set(duplicateStories)];
    throw new EpicMapError('duplicate_story_in_slices', `story assigned more than once: ${uniq.join(', ')}`, uniq);
  }

  const unassigned = epicStoryRefs.filter((ref) => !storyToSlice.has(ref));
  if (unassigned.length > 0) {
    throw new EpicMapError('unassigned_story', `epic stories missing from slices: ${unassigned.join(', ')}`, unassigned);
  }

  // Validate story metadata nodes.
  const storyMap = new Map<string, StoryNode>();
  for (const rawNode of input.stories ?? []) {
    if (!rawNode || typeof rawNode !== 'object') {
      throw new EpicMapError('invalid_slice', 'each story node must be an object');
    }
    const id = normalizeStoryRef(rawNode.id);
    if (!id) {
      throw new EpicMapError('invalid_slice', 'story node id is required');
    }
    if (!epicStorySet.has(id)) {
      throw new EpicMapError('unknown_story', `story metadata supplied for unknown story ${id}`, [id]);
    }
    if (storyMap.has(id)) {
      throw new EpicMapError('invalid_slice', `duplicate story node for ${id}`);
    }
    const status: StoryStatus = rawNode.status ?? 'planned';
    if (!VALID_STORY_STATUSES.includes(status)) {
      throw new EpicMapError('invalid_slice', `story ${id}: invalid status "${String(rawNode.status)}"`);
    }
    if (rawNode.size_hours !== undefined) {
      if (typeof rawNode.size_hours !== 'number' || !Number.isFinite(rawNode.size_hours) || rawNode.size_hours <= 0) {
        throw new EpicMapError('invalid_slice', `story ${id}: size_hours must be a positive number`);
      }
      if (rawNode.size_hours > config.sprint.duration_hours) {
        warnings.push(
          `story ${id} (${rawNode.size_hours}h) exceeds sprint.duration_hours (${config.sprint.duration_hours}h) and should be split before entering a sprint`,
        );
      }
    }
    storyMap.set(id, {
      ...rawNode,
      id,
      status,
      dependencies: Array.isArray(rawNode.dependencies) ? rawNode.dependencies.map((d) => String(d ?? '')) : [],
    });
  }

  for (const ref of epicStoryRefs) {
    if (!storyMap.has(ref)) {
      storyMap.set(ref, { id: ref, title: ref, status: 'planned', dependencies: [] });
    }
  }

  // Parse story dependencies & check story cycles.
  const intraStoryDeps = new Map<string, string[]>();
  for (const ref of epicStoryRefs) {
    const node = storyMap.get(ref)!;
    const deps: string[] = [];
    const seenDeps = new Set<string>();
    for (const rawDep of node.dependencies ?? []) {
      const parsed = parseDependencyRef(rawDep);
      if (!parsed.ref || parsed.stubbed) continue;
      if (epicStorySet.has(parsed.ref)) {
        if (!seenDeps.has(parsed.ref)) {
          seenDeps.add(parsed.ref);
          deps.push(parsed.ref);
        }
      } else if (!parsed.annotatedDone) {
        warnings.push(
          `story ${ref} has external dependency ${parsed.ref} outside this epic (ensure it is done or stubbed before planning)`,
        );
      }
    }
    intraStoryDeps.set(ref, deps);
  }

  const storyCycle = detectCycle(epicStoryRefs, (id) => intraStoryDeps.get(id) ?? []);
  if (storyCycle) {
    throw new EpicMapError('story_cycle', `story dependency cycle detected: ${storyCycle.join(' -> ')}`, storyCycle);
  }

  // Validate explicit slice depends_on and merge with story-induced cross-slice dependencies.
  const sliceIndex = new Map<string, number>();
  sliceOrder.forEach((id, i) => sliceIndex.set(id, i));

  const inducedSliceDeps = new Map<string, Set<string>>();
  for (const id of sliceOrder) inducedSliceDeps.set(id, new Set<string>());

  for (const ref of epicStoryRefs) {
    const targetSlice = storyToSlice.get(ref)!;
    for (const depRef of intraStoryDeps.get(ref) ?? []) {
      const sourceSlice = storyToSlice.get(depRef)!;
      if (sourceSlice !== targetSlice) {
        inducedSliceDeps.get(targetSlice)!.add(sourceSlice);
      }
    }
  }

  const mergedSliceDeps = new Map<string, string[]>();
  for (const id of sliceOrder) {
    const spec = sliceMap.get(id)!;
    const explicit = spec.depends_on ?? [];
    for (const depId of explicit) {
      if (depId === id) {
        throw new EpicMapError('unknown_slice_dependency', `slice ${id} cannot depend on itself`, [depId]);
      }
      if (!sliceMap.has(depId)) {
        throw new EpicMapError('unknown_slice_dependency', `slice ${id} depends_on unknown slice ${depId}`, [depId]);
      }
    }
    const induced = inducedSliceDeps.get(id)!;
    if (explicit.length > 0) {
      for (const ind of induced) {
        if (!explicit.includes(ind)) {
          warnings.push(`slice ${id}: added dependency on ${ind} inferred from story dependencies`);
        }
      }
    }
    const unionSet = new Set<string>([...explicit, ...induced]);
    const orderedUnion = sliceOrder.filter((candidate) => unionSet.has(candidate));
    mergedSliceDeps.set(id, orderedUnion);
  }

  const sliceCycle = detectCycle(sliceOrder, (id) => mergedSliceDeps.get(id) ?? []);
  if (sliceCycle) {
    throw new EpicMapError('slice_cycle', `slice dependency cycle detected: ${sliceCycle.join(' -> ')}`, sliceCycle);
  }

  // Deterministic topological order (Kahn's algorithm breaking ties by sliceOrder index).
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of sliceOrder) {
    inDegree.set(id, mergedSliceDeps.get(id)!.length);
    dependents.set(id, []);
  }
  for (const id of sliceOrder) {
    for (const dep of mergedSliceDeps.get(id)!) {
      dependents.get(dep)!.push(id);
    }
  }
  const available = sliceOrder.filter((id) => (inDegree.get(id) ?? 0) === 0);
  const topoOrder: string[] = [];
  while (available.length > 0) {
    available.sort((a, b) => (sliceIndex.get(a) ?? 0) - (sliceIndex.get(b) ?? 0));
    const current = available.shift()!;
    topoOrder.push(current);
    for (const next of dependents.get(current)!) {
      const rem = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, rem);
      if (rem === 0) available.push(next);
    }
  }

  // Compute strict ancestors for transitive reduction of visual edges.
  const ancestors = new Map<string, Set<string>>();
  for (const id of topoOrder) {
    const anc = new Set<string>();
    for (const dep of mergedSliceDeps.get(id)!) {
      anc.add(dep);
      for (const grand of ancestors.get(dep)!) anc.add(grand);
    }
    ancestors.set(id, anc);
  }

  const visualDepsMap = new Map<string, string[]>();
  for (const id of sliceOrder) {
    const deps = mergedSliceDeps.get(id)!;
    const reduced = deps.filter((u) => !deps.some((w) => w !== u && ancestors.get(w)!.has(u)));
    visualDepsMap.set(id, reduced);
  }

  // Compute slice status, wave, remaining_wave, and hours in topological order.
  const sliceStatusMap = new Map<string, SliceStatus>();
  const waveMap = new Map<string, number>();
  const remainingWaveMap = new Map<string, number | null>();
  const sliceHoursMap = new Map<string, { hours: number; hasEstimated: boolean }>();

  for (const id of topoOrder) {
    const spec = sliceMap.get(id)!;
    const deps = mergedSliceDeps.get(id)!;
    const nodes = spec.stories.map((ref) => storyMap.get(ref)!);

    const allDone = nodes.every((st) => st.status === 'done');
    const anyActive = nodes.some((st) => st.status === 'in_progress' || st.status === 'done');
    const undeliveredDeps = deps.filter((d) => sliceStatusMap.get(d) !== 'done');

    let status: SliceStatus;
    if (allDone) {
      status = 'done';
    } else if (anyActive) {
      status = 'in_progress';
      if (undeliveredDeps.length > 0) {
        warnings.push(
          `slice ${id} is in_progress while upstream slice(s) ${undeliveredDeps.join(', ')} are not yet done`,
        );
      }
    } else if (undeliveredDeps.length === 0) {
      status = 'ready';
    } else {
      status = 'blocked';
    }
    sliceStatusMap.set(id, status);

    const wave = deps.length === 0 ? 1 : 1 + Math.max(...deps.map((d) => waveMap.get(d)!));
    waveMap.set(id, wave);

    const remainingWave =
      status === 'done'
        ? null
        : undeliveredDeps.length === 0
          ? 1
          : 1 + Math.max(...undeliveredDeps.map((d) => remainingWaveMap.get(d)!));
    remainingWaveMap.set(id, remainingWave);

    let sumHours = 0;
    let hasEstimated = false;
    for (const st of nodes) {
      if (typeof st.size_hours === 'number') {
        sumHours += st.size_hours;
        hasEstimated = true;
      }
    }
    sliceHoursMap.set(id, { hours: round2(sumHours), hasEstimated });
  }

  const resolvedSlices: ResolvedSlice[] = sliceOrder.map((id) => {
    const spec = sliceMap.get(id)!;
    const hrs = sliceHoursMap.get(id)!;
    return {
      id,
      title: spec.title,
      demo: spec.demo,
      stories: [...spec.stories],
      depends_on: [...mergedSliceDeps.get(id)!],
      visual_depends_on: [...visualDepsMap.get(id)!],
      wave: waveMap.get(id)!,
      remaining_wave: remainingWaveMap.get(id)!,
      status: sliceStatusMap.get(id)!,
      size_hours: hrs.hours,
      has_estimated_hours: hrs.hasEstimated,
    };
  });

  const resolvedById = new Map<string, ResolvedSlice>(resolvedSlices.map((s) => [s.id, s]));
  const epic_delivered = epicStoryRefs.every((ref) => storyMap.get(ref)!.status === 'done');
  const min_sprints = Math.max(...resolvedSlices.map((s) => s.wave));
  const remaining_min_sprints = epic_delivered
    ? 0
    : Math.max(...resolvedSlices.filter((s) => s.remaining_wave !== null).map((s) => s.remaining_wave!));

  // Backtrack critical_chain from the first slice at wave === min_sprints.
  const critical_chain: string[] = [];
  let cursor = resolvedSlices.find((s) => s.wave === min_sprints);
  while (cursor) {
    critical_chain.unshift(cursor.id);
    if (cursor.wave <= 1) break;
    const targetWave = cursor.wave - 1;
    const prevId = cursor.depends_on.find((depId) => resolvedById.get(depId)?.wave === targetWave);
    cursor = prevId ? resolvedById.get(prevId) : undefined;
  }

  const ready_slices = resolvedSlices.filter((s) => s.status === 'ready').map((s) => s.id);
  const total_story_hours = round2(resolvedSlices.reduce((sum, s) => sum + s.size_hours, 0));

  // Render Mermaid flowchart LR.
  const nodeIds = buildMermaidNodeIds(resolvedSlices);
  const mermaidLines: string[] = ['flowchart LR'];
  for (const s of resolvedSlices) {
    const nid = nodeIds.get(s.id)!;
    const hrsSuffix = s.has_estimated_hours ? ` (${s.size_hours}h)` : '';
    const line1 = `${escapeMermaidLabel(s.id)} · Wave ${s.wave}`;
    const line2 = escapeMermaidLabel(s.title);
    const line3 = `${escapeMermaidLabel(s.stories.join(', '))}${hrsSuffix}`;
    mermaidLines.push(`  ${nid}["${line1}<br/>${line2}<br/>${line3}"]`);
  }
  for (const s of resolvedSlices) {
    const dst = nodeIds.get(s.id)!;
    for (const depId of s.visual_depends_on) {
      const src = nodeIds.get(depId)!;
      mermaidLines.push(`  ${src} --> ${dst}`);
    }
  }
  mermaidLines.push('  classDef done fill:#2e7d32,color:#fff,stroke:#1b5e20;');
  mermaidLines.push('  classDef now fill:#f9a825,color:#000,stroke:#f57f17;');
  mermaidLines.push('  classDef ready fill:#1565c0,color:#fff,stroke:#0d47a1;');
  mermaidLines.push('  classDef next fill:#eceff1,color:#000,stroke:#90a4ae;');

  const byClass: Record<SliceStatus, string[]> = {
    done: [],
    in_progress: [],
    ready: [],
    blocked: [],
  };
  for (const s of resolvedSlices) {
    byClass[s.status].push(nodeIds.get(s.id)!);
  }
  if (byClass.done.length) mermaidLines.push(`  class ${byClass.done.join(',')} done`);
  if (byClass.in_progress.length) mermaidLines.push(`  class ${byClass.in_progress.join(',')} now`);
  if (byClass.ready.length) mermaidLines.push(`  class ${byClass.ready.join(',')} ready`);
  if (byClass.blocked.length) mermaidLines.push(`  class ${byClass.blocked.join(',')} next`);

  const mermaid = mermaidLines.join('\n');

  const doneSlices = resolvedSlices.filter((s) => s.status === 'done').length;
  const doneStories = epicStoryRefs.filter((ref) => storyMap.get(ref)!.status === 'done').length;

  const marker: EpicMapMarker = {
    v: 1,
    epic_delivered,
    min_sprints,
    remaining_min_sprints,
    critical_chain,
    ready_slices,
    total_story_hours,
    slices: resolvedSlices.map((s) => ({
      id: s.id,
      wave: s.wave,
      remaining_wave: s.remaining_wave,
      status: s.status,
      stories: s.stories,
      depends_on: s.depends_on,
    })),
  };

  const markerJson = JSON.stringify(marker).replace(/-->/g, '--\\u003e');

  const tableRows = resolvedSlices.map((s) => {
    const hrs = s.has_estimated_hours ? `${s.size_hours}h` : '—';
    const deps = s.depends_on.length ? s.depends_on.join(', ') : '—';
    return `| ${escapeTableCell(s.id)} (${escapeTableCell(s.title)}) | ${s.wave} | ${escapeTableCell(s.demo)} | ${escapeTableCell(s.stories.join(', '))} | ${hrs} | ${escapeTableCell(deps)} | ${statusLabel(s.status)} |`;
  });

  const statusLine = epic_delivered
    ? `**Epic status:** Delivered (all ${epicStoryRefs.length} stories across ${resolvedSlices.length} slices Done)`
    : `**Epic status:** In progress (${doneSlices}/${resolvedSlices.length} slices delivered · ${doneStories}/${epicStoryRefs.length} stories Done)`;

  const sprintWord = remaining_min_sprints === 1 ? 'sprint' : 'sprints';
  const sizingLine = `**Sizing:** ${min_sprints}-sprint epic (dependency chain: ${critical_chain.join(' -> ')}; ${remaining_min_sprints} ${sprintWord} remaining · ${total_story_hours}h total across ${epicStoryRefs.length} stories; sprint block ${config.sprint.duration_hours}h)`;

  const readyLine = ready_slices.length
    ? `**Ready for next sprint:** ${ready_slices.join(', ')} (can share a sprint; sprint review demos all finished slices)`
    : epic_delivered
      ? '**Ready for next sprint:** none — epic delivered'
      : '**Ready for next sprint:** none — finish active slice(s) to unblock downstream slices';

  const markdown = [
    '<!-- fleet-epic-map:start -->',
    statusLine,
    sizingLine,
    readyLine,
    '',
    '```mermaid',
    mermaid,
    '```',
    '',
    '| Slice | Wave | Demonstrable moment (sprint review demo) | Stories | Size (h) | Depends on | Status |',
    '|---|---|---|---|---|---|---|',
    ...tableRows,
    '',
    `<!-- fleet-epic-map ${markerJson} -->`,
    '<!-- fleet-epic-map:end -->',
  ].join('\n');

  assertNoSecrets(markdown);

  return {
    epic_delivered,
    min_sprints,
    remaining_min_sprints,
    critical_chain,
    ready_slices,
    total_story_hours,
    slices: resolvedSlices,
    mermaid,
    markdown,
    marker,
    warnings,
  };
}

export function applyEpicMapToMarkdown(epicMarkdown: string, renderedMap: string): string {
  assertNoSecrets(epicMarkdown);
  assertNoSecrets(renderedMap);

  const boundedRe = /<!-- fleet-epic-map:start -->[\s\S]*?<!-- fleet-epic-map:end -->/;
  if (boundedRe.test(epicMarkdown)) {
    return epicMarkdown.replace(boundedRe, () => renderedMap);
  }

  const sectionRe = /^(## Slice map[^\n]*\r?\n)(?:<!--\s*Rendered by Archie[^>]*-->\r?\n?)?/m;
  if (sectionRe.test(epicMarkdown)) {
    return epicMarkdown.replace(sectionRe, (_m, heading: string) => `${heading}\n${renderedMap}\n`);
  }

  const insertBeforeRe = /^## (Stories|Out of scope|Signatures)\b/m;
  if (insertBeforeRe.test(epicMarkdown)) {
    return epicMarkdown.replace(insertBeforeRe, (match) => `## Slice map\n\n${renderedMap}\n\n${match}`);
  }

  const sep = epicMarkdown.endsWith('\n') ? '\n' : '\n\n';
  return `${epicMarkdown}${sep}## Slice map\n\n${renderedMap}\n`;
}

export function parseEpicMapMarker(markdown: string): EpicMapMarker | null {
  const m = /<!-- fleet-epic-map (\{[^\n]*?\}) -->/.exec(markdown);
  if (!m?.[1]) return null;
  try {
    const parsed = JSON.parse(m[1]) as EpicMapMarker;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.slices)) return null;
    return parsed;
  } catch {
    return null;
  }
}
