// Definition of Ready checker (process/definition-of-ready.md, process/templates/README.md).
// 1) header matches the JSON Schema, 2) acceptance criteria are observable, 3) signers cover every lens per config.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { type ProductConfig, DEFAULTS, LENSES } from '../config/schema.ts';
import { type Schema, validateSchema } from './jsonschema.ts';
import { type EpicMap, checkEpicMap } from '../epicmap/validate.ts';
import { classifyApproval, type TeamMember } from '../approval/count.ts';

const TEMPLATES = new URL('../../../process/templates/', import.meta.url);
const loadSchema = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, TEMPLATES)), 'utf8')) as Schema;

/** What the harness knows about the story's epic. Without it a story cannot be Ready (fail closed). */
export interface EpicContext {
  /** Parsed header of the epic (process/templates/epic.md). */
  epic?: Record<string, unknown>;
  /** The epic's map data file, parsed. */
  map?: EpicMap;
  /** Approval state of the map: the epic issue's label and the map version the product team approved. */
  approval?: { label: 'epic-map:approved' | 'epic-map:proposed' | null; approved_version: number | null };
  /** Product team. Without it, signatures do not count (fail closed). */
  team?: TeamMember[];
  /** When set, the story or epic must name this product. */
  productId?: string;
}

export interface DorResult { ready: boolean; errors: string[]; warnings: string[] }

export function parseFrontMatter(markdown: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parse(m[1] ?? '') as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

const VAGUE = /\b(works?|properly|correctly|fast|quickly|user[- ]friendly|intuitive|robust|seamless(ly)?|etc\.?|as expected|appropriate(ly)?)\b/i;
const MEASURE = /\d|"[^"]+"|'[^']+'|\b(shows?|lists?|returns?|redirect(s|ed)?|displays?|rejects?|logs?|status|error|disabled|enabled|visible|hidden|created|deleted|sent)\b/i;
const PLACEHOLDER = /<[^>]+>/;

interface Signature { role: string; signer: string; lenses: string[]; version: number }

export function checkStory(header: Record<string, unknown>, config: ProductConfig = DEFAULTS, ctx: EpicContext = {}): DorResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const kind = header.kind === 'epic' ? 'epic' : 'story';
  errors.push(...validateSchema(loadSchema(`${kind}.schema.json`), header));

  const placeholders = JSON.stringify(header).match(/<[^<>"]+>/g);
  if (placeholders) errors.push(`unfilled template placeholders: ${[...new Set(placeholders)].slice(0, 5).join(' ')}`);

  if (kind === 'story' && header.template !== config.dor.template)
    errors.push(`story template ${String(header.template ?? '(none)')} is not this product's story template ${config.dor.template}`);
  if (ctx.productId && header.product !== ctx.productId)
    errors.push(`story belongs to product ${String(header.product ?? '(none)')}, not ${ctx.productId}`);

  errors.push(...checkEpicGate(kind, header, ctx));

  if (kind === 'story') {
    for (const ac of (header.acceptance_criteria as Array<Record<string, string>> | undefined) ?? []) {
      const then = String(ac.then ?? '');
      if (PLACEHOLDER.test(then)) continue;
      if (VAGUE.test(then) && !MEASURE.test(then.replace(VAGUE, ''))) errors.push(`${ac.id}: "then" is vague; state an observable, measurable result`);
      else if (!MEASURE.test(then)) warnings.push(`${ac.id}: "then" may not be observable; name what a person or test sees`);
    }
  }

  // Signers: every lens the product's Ready rule assigns must be signed by enough people whose
  // signature counts under the same identity rules as a grooming approval (team, role held, current version).
  const version = header.version as number;
  const team = ctx.team ?? [];
  const readyRoles = [...new Set(config.dor.signers.map((s) => s.role).filter((r) => r.length > 0))];
  if (team.length === 0) errors.push('product team was not supplied: Ready checks fail closed');
  const rawSigs = ((header.signatures as Signature[] | undefined) ?? []).filter((s) => s);
  const allowTwoRoles = config.dor.allow_same_person_multiple_roles;
  const sigs: Signature[] = [];
  for (const s of rawSigs) {
    const member = team.find((m) => m.id === s.signer);
    // When the product allows one person in two roles, count the claimed Ready role if they are on the team.
    const teamForSig = allowTwoRoles && member
      ? team.map((m) => (m.id === s.signer ? { ...m, role: s.role } : m))
      : team;
    const decision = classifyApproval(
      { memberId: s.signer, role: s.role, version: s.version },
      teamForSig,
      { roles: readyRoles },
      version,
    );
    if (decision.counts) sigs.push(s);
    else warnings.push(`signature by ${s.signer || '(none)'} as ${s.role || '(none)'} does not count: ${decision.reason}`);
  }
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
    const teamIds = new Set(team.map((m) => m.id));
    const roleBySigner = new Map<string, Set<string>>();
    for (const s of rawSigs) {
      if (s.version !== version || !teamIds.has(s.signer)) continue;
      roleBySigner.set(s.signer, (roleBySigner.get(s.signer) ?? new Set()).add(s.role));
    }
    for (const [signer, roles] of roleBySigner) if (roles.size > 1) errors.push(`${signer} signed as ${[...roles].join(' and ')}; product does not allow one person in two roles`);
  }
  return { ready: errors.length === 0, errors, warnings };
}

const refNumber = (ref: unknown): number | null => { const m = /^#(\d+)$/.exec(String(ref ?? '')); return m ? Number(m[1]) : null; };

/**
 * Epic gate of the Definition of Ready (process/definition-of-ready.md). A story is Ready only if its epic uses the epic
 * template with a business outcome, the epic's map passes the epic-map validator and the product team approved this
 * version of it, and the story sits in a slice of that map. An epic is Ready only with an approved, valid map.
 */
export function checkEpicGate(kind: 'story' | 'epic', header: Record<string, unknown>, ctx: EpicContext): string[] {
  const e: string[] = [];
  const epic = kind === 'epic' ? header : ctx.epic;
  const epicRef = kind === 'epic' ? `#${String(header.number)}` : String(header.epic ?? '');
  if (!epic) { e.push(`epic ${epicRef || '(none)'} was not found: a story is Ready only inside an epic that uses the epic template`); return e; }
  if (kind === 'story') {
    const epicErrors = validateSchema(loadSchema('epic.schema.json'), epic);
    for (const x of epicErrors) e.push(`epic ${epicRef}: ${x}`);
    const ph = JSON.stringify(epic).match(/<[^<>"]+>/g);
    if (ph) e.push(`epic ${epicRef}: unfilled template placeholders ${[...new Set(ph)].slice(0, 3).join(' ')}`);
    if (refNumber(header.epic) !== epic.number) e.push(`story says it belongs to epic ${epicRef} but the epic found is #${String(epic.number)}`);
  }
  const map = ctx.map;
  if (!map) { e.push(`epic ${epicRef} has no epic map: write one (process/epic-map.md) and get it approved`); return e; }
  const r = checkEpicMap(map, Array.isArray(epic.stories) ? (epic.stories as string[]) : undefined);
  for (const x of r.errors) e.push(`epic map: ${x}`);
  if (map.epic?.number !== epic.number) e.push(`epic map is for epic #${String(map.epic?.number)}, not ${epicRef}`);
  const ap = ctx.approval;
  if (ap?.label !== 'epic-map:approved') e.push(`epic map is not approved (label ${ap?.label ?? 'none'}): the product team must approve it first`);
  else if (ap.approved_version !== map.version) e.push(`epic map changed after approval (approved version ${ap.approved_version ?? 'none'}, map is version ${map.version}): not Ready until the product team approves it again`);
  if (kind === 'story') {
    const ref = String(header.ref ?? '');
    if (!map.stories.includes(ref)) e.push(`story ${ref} is not one of the epic map's stories`);
    const slice = map.slices.find((s) => s.id === header.slice);
    if (!slice) e.push(`story is assigned to slice ${String(header.slice)}, which is not in the epic map`);
    else if (!slice.stories.includes(ref)) e.push(`slice ${slice.id} of the epic map does not include story ${ref}`);
  }
  return e;
}

export function checkStoryMarkdown(markdown: string, config?: ProductConfig, ctx?: EpicContext): DorResult {
  try { return checkStory(parseFrontMatter(markdown), config, ctx); }
  catch (err) { return { ready: false, errors: [(err as Error).message], warnings: [] }; }
}
