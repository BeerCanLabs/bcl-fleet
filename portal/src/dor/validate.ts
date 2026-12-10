// Definition of Ready checker (process/definition-of-ready.md, process/templates/README.md).
// 1) header matches the JSON Schema, 2) acceptance criteria are observable, 3) signers cover every lens per config.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { type ProductConfig, DEFAULTS, LENSES } from '../config/schema.ts';
import { type Schema, validateSchema } from './jsonschema.ts';

const TEMPLATES = new URL('../../../process/templates/', import.meta.url);
const loadSchema = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, TEMPLATES)), 'utf8')) as Schema;

export interface DorResult { ready: boolean; errors: string[]; warnings: string[] }

export function parseFrontMatter(markdown: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parse(m[1] ?? '') as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

export const VAGUE = /\b(works?|properly|correctly|fast|quickly|user[- ]friendly|intuitive|robust|seamless(ly)?|etc\.?|as expected|appropriate(ly)?)\b/i;
export const MEASURE = /\d|"[^"]+"|'[^']+'|\b(shows?|lists?|returns?|redirect(s|ed)?|displays?|rejects?|logs?|status|error|disabled|enabled|visible|hidden|created|deleted|sent)\b/i;
export const DEMO_MEASURE = new RegExp(`${MEASURE.source}|\\b(opens?|sees?|views?|clicks?|downloads?|uploads?|filters?|selects?|renders?|displayed)\\b|/[a-z0-9/_-]+`, 'i');
export const PLACEHOLDER = /<[^>]+>/;

interface Signature { role: string; signer: string; lenses: string[]; version: number }

function normalizeRef(raw: string): string {
  return /^\s*([^\s(]+)/.exec(raw)?.[1] ?? '';
}

function checkEpicSlices(header: Record<string, unknown>, errors: string[], warnings: string[]): void {
  const rawSlices = header.slices as Array<Record<string, unknown>> | undefined;
  if (!Array.isArray(rawSlices) || rawSlices.length === 0) return;

  const rawStories = Array.isArray(header.stories) ? (header.stories as unknown[]).map((s) => normalizeRef(String(s ?? ''))) : [];
  const epicStories = new Set(rawStories.filter(Boolean));
  if (epicStories.size === 0) {
    errors.push('slices: cannot define slices when epic stories list is empty');
    return;
  }

  const sliceIds = new Set<string>();
  const sliceMap = new Map<string, Record<string, unknown>>();
  for (const s of rawSlices) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.id ?? '');
    if (!id) continue;
    if (sliceIds.has(id)) errors.push(`slice ${id}: duplicate slice id`);
    sliceIds.add(id);
    sliceMap.set(id, s);

    const demo = String(s.demo ?? '');
    if (demo && !PLACEHOLDER.test(demo)) {
      if (VAGUE.test(demo) && !DEMO_MEASURE.test(demo.replace(VAGUE, ''))) {
        errors.push(`slice ${id}: "demo" is vague; state an observable, demonstrable result`);
      } else if (!DEMO_MEASURE.test(demo)) {
        warnings.push(`slice ${id}: "demo" may not be observable; name what the product team sees at sprint review`);
      }
    }
  }

  const assigned = new Map<string, string>();
  for (const s of rawSlices) {
    if (!s || typeof s !== 'object') continue;
    const id = String(s.id ?? '');
    for (const rawRef of (s.stories as unknown[] | undefined) ?? []) {
      const ref = normalizeRef(String(rawRef ?? ''));
      if (!ref) continue;
      if (!epicStories.has(ref)) errors.push(`slice ${id}: story ${ref} is not listed in epic.stories`);
      else if (assigned.has(ref)) errors.push(`story ${ref}: assigned to multiple slices (${assigned.get(ref)}, ${id})`);
      else assigned.set(ref, id);
    }
    for (const dep of (s.depends_on as unknown[] | undefined) ?? []) {
      const depId = String(dep ?? '');
      if (!depId) continue;
      if (depId === id) errors.push(`slice ${id}: cannot depend on itself`);
      else if (!sliceIds.has(depId)) errors.push(`slice ${id}: depends_on unknown slice ${depId}`);
    }
  }

  for (const ref of epicStories) {
    if (!assigned.has(ref)) errors.push(`story ${ref}: unassigned; every epic story must belong to a slice`);
  }

  // Cycle check on explicit slice depends_on.
  const state = new Map<string, 1 | 2>();
  const visit = (id: string, stack: string[]): void => {
    state.set(id, 1);
    stack.push(id);
    const deps = ((sliceMap.get(id)?.depends_on as unknown[] | undefined) ?? []).map((d) => String(d ?? ''));
    for (const dep of deps) {
      if (!sliceIds.has(dep) || dep === id) continue;
      const st = state.get(dep);
      if (st === 1) {
        const idx = stack.indexOf(dep);
        const cycle = [...stack.slice(idx), dep].reverse();
        errors.push(`slice dependency cycle: ${cycle.join(' -> ')}`);
        continue;
      }
      if (!st) visit(dep, stack);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of sliceIds) if (!state.get(id)) visit(id, []);
}

export function checkStory(header: Record<string, unknown>, config: ProductConfig = DEFAULTS): DorResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const kind = header.kind === 'epic' ? 'epic' : 'story';
  errors.push(...validateSchema(loadSchema(`${kind}.schema.json`), header));

  const placeholders = JSON.stringify(header).match(/<[^<>"]+>/g);
  if (placeholders) errors.push(`unfilled template placeholders: ${[...new Set(placeholders)].slice(0, 5).join(' ')}`);

  if (kind === 'story') {
    for (const ac of (header.acceptance_criteria as Array<Record<string, string>> | undefined) ?? []) {
      const then = String(ac.then ?? '');
      if (PLACEHOLDER.test(then)) continue;
      if (VAGUE.test(then) && !MEASURE.test(then.replace(VAGUE, ''))) errors.push(`${ac.id}: "then" is vague; state an observable, measurable result`);
      else if (!MEASURE.test(then)) warnings.push(`${ac.id}: "then" may not be observable; name what a person or test sees`);
    }
  } else if (!placeholders) {
    checkEpicSlices(header, errors, warnings);
  }

  // Signers: every lens the config assigns must be signed by enough people in that role, on the current version.
  const version = header.version as number;
  const sigs = ((header.signatures as Signature[] | undefined) ?? []).filter((s) => s && s.version === version);
  const stale = ((header.signatures as Signature[] | undefined) ?? []).length - sigs.length;
  if (stale > 0) warnings.push(`${stale} signature(s) are for an older version and do not count`);
  const lensesNeeded = kind === 'epic' ? ['product'] : [...LENSES];
  for (const rule of config.dor.signers) {
    const needed = rule.lenses.filter((l) => lensesNeeded.includes(l));
    if (!needed.length) continue;
    for (const lens of needed) {
      const signers = new Set(sigs.filter((s) => s.role === rule.role && s.lenses?.includes(lens)).map((s) => s.signer));
      if (signers.size < rule.min) errors.push(`lens ${lens}: needs ${rule.min} signature(s) from ${rule.role} on version ${version}, has ${signers.size}`);
    }
  }
  if (!config.dor.allow_same_person_multiple_roles) {
    const roleBySigner = new Map<string, Set<string>>();
    for (const s of sigs) roleBySigner.set(s.signer, (roleBySigner.get(s.signer) ?? new Set()).add(s.role));
    for (const [signer, roles] of roleBySigner) if (roles.size > 1) errors.push(`${signer} signed as ${[...roles].join(' and ')}; product does not allow one person in two roles`);
  }
  return { ready: errors.length === 0, errors, warnings };
}

export function checkStoryMarkdown(markdown: string, config?: ProductConfig): DorResult {
  try { return checkStory(parseFrontMatter(markdown), config); }
  catch (err) { return { ready: false, errors: [(err as Error).message], warnings: [] }; }
}
