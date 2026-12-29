// Definition of Ready checker (process/definition-of-ready.md, process/templates/README.md).
// 1) header matches the JSON Schema, 2) acceptance criteria are observable, 3) signers cover every lens per config.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseLimitedYaml, type YamlBudget } from '../limited-yaml.ts';
import { type ProductConfig, DEFAULTS, LENSES } from '../config/schema.ts';
import { type Schema, validateSchema } from './jsonschema.ts';
import { type EpicMap, checkEpicMap } from '../epicmap/validate.ts';
import { checkIntentMap, isIntentMap, type IntentMap } from './intent-map.ts';
import { checkUxGrooming } from '../uxgroom/groom.ts';
import { checkStoryLayer } from './frontend.ts';
import { DRAFT_REQUIRED_MESSAGE, type FleetConfig, FLEET_DEFAULTS, isDraftAddonOn } from '../setup/fleet-config.ts';
import { hashTicketText } from '../../../skills/review/src/ticket.ts';
import { classifyApproval, type TeamMember } from '../approval/count.ts';

const TEMPLATES = new URL('../../../process/templates/', import.meta.url);
const loadSchema = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(name, TEMPLATES)), 'utf8')) as Schema;

/** What the harness knows about the story's epic. Without it a story cannot be Ready (fail closed). */
export interface EpicContext {
  /** Parsed header of the epic (process/templates/epic.md). */
  epic?: Record<string, unknown>;
  /** The epic's map data file, parsed. */
  map?: EpicMap | IntentMap;
  /** Approval state of the map: the epic issue's label and the map version the product team approved. */
  approval?: { label: 'epic-map:approved' | 'epic-map:proposed' | null; approved_version: number | null };
  /** Full epic markdown, hashed and compared with Rev's review record. */
  epic_markdown?: string;
  /** Rev's two-pass review of the epic. Counted only from the Rev identity, for the current text. */
  review?: { outcome: string; text_sha256: string; author: string };
  /** Reviewer identity the record must come from. Default `rev`. */
  rev_identity?: string;
  /** Product team. Without it, signatures do not count (fail closed). */
  team?: TeamMember[];
  /**
   * Whether the signer gave this approval in the portal. When set, a signature without one does not count. A caller
   * that has no portal records leaves it out.
   */
  signed?: (signature: { signer: string; role: string; version: number }) => boolean;
  /** When set, the story or epic must name this product. */
  productId?: string;
}

export interface DorResult { ready: boolean; errors: string[]; warnings: string[] }

export function parseFrontMatter(markdown: string, budget?: YamlBudget): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parseLimitedYaml(m[1] ?? '', budget);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

const VAGUE = /\b(works?|properly|correctly|fast|quickly|user[- ]friendly|intuitive|robust|seamless(ly)?|etc\.?|as expected|appropriate(ly)?)\b/i;
const MEASURE = /\d|"[^"]+"|'[^']+'|\b(shows?|lists?|returns?|redirect(s|ed)?|displays?|rejects?|logs?|status|error|disabled|enabled|visible|hidden|created|deleted|sent)\b/i;
const PLACEHOLDER = /<[^<>]+>/;

interface Signature { role: string; signer: string; lenses: string[]; version: number }

export function checkStory(header: Record<string, unknown>, config: ProductConfig = DEFAULTS, ctx: EpicContext = {}, fleet: FleetConfig = FLEET_DEFAULTS): DorResult {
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
  errors.push(...checkDraftArchitecture(kind, header, ctx, fleet));

  if (kind === 'story') {
    for (const ac of (header.acceptance_criteria as Array<Record<string, string>> | undefined) ?? []) {
      const then = String(ac.then ?? '');
      if (PLACEHOLDER.test(then)) continue;
      if (VAGUE.test(then) && !MEASURE.test(then.replace(VAGUE, ''))) errors.push(`${ac.id}: "then" is vague; state an observable, measurable result`);
      else if (!MEASURE.test(then)) warnings.push(`${ac.id}: "then" may not be observable; name what a person or test sees`);
    }
    errors.push(...checkUxGrooming(header, config));
    errors.push(...checkStoryLayer(header));
  }

  // The team approved what the story is for when it approved the intent map, so nobody signs the story again.
  if (approvedOnItsMap(ctx)) return { ready: errors.length === 0, errors, warnings };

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
    if (decision.counts && ctx.signed && !ctx.signed(s)) {
      warnings.push(`signature by ${s.signer} as ${s.role} does not count: the portal has no approval by ${s.signer} as ${s.role} for version ${s.version}`);
    } else if (decision.counts) sigs.push(s);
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

/** The epic's map is an intent map, and the product team approved this version of it. */
function approvedOnItsMap(ctx: EpicContext): boolean {
  return isIntentMap(ctx.map) && ctx.approval?.label === 'epic-map:approved' && ctx.approval.approved_version === ctx.map.version;
}

const refNumber = (ref: unknown): number | null => { const m = /^#(\d+)$/.exec(String(ref ?? '')); return m ? Number(m[1]) : null; };

/**
 * Epic gate of the Definition of Ready (process/definition-of-ready.md). A story is Ready only if its epic uses the epic
 * template with a business outcome, the epic's map passes the epic-map validator and the product team approved this
 * version of it, and the story sits in a slice of that map. An epic is Ready only with an approved, valid map.
 */
export function checkEpicGate(
  kind: 'story' | 'epic',
  header: Record<string, unknown>,
  ctx: EpicContext,
  opts: { requireApproval?: boolean; requireReview?: boolean } = {},
): string[] {
  const requireApproval = opts.requireApproval ?? true;
  const requireReview = opts.requireReview ?? true;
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
  if (isIntentMap(map)) e.push(...checkIntentMap(map, epic, kind === 'story' ? header : null));
  else {
    const r = checkEpicMap(map, Array.isArray(epic.stories) ? (epic.stories as string[]) : undefined);
    for (const x of r.errors) e.push(`epic map: ${x}`);
    if (map.epic?.number !== epic.number) e.push(`epic map is for epic #${String(map.epic?.number)}, not ${epicRef}`);
  }
  if (requireApproval) {
    const ap = ctx.approval;
    if (ap?.label !== 'epic-map:approved') e.push(`epic map is not approved (label ${ap?.label ?? 'none'}): the product team must approve it first`);
    else if (ap.approved_version !== map.version) e.push(`epic map changed after approval (approved version ${ap.approved_version ?? 'none'}, map is version ${map.version}): not Ready until the product team approves it again`);
  }
  if (requireReview) e.push(...checkEpicReviewRecord(epicRef, ctx));
  if (kind === 'story' && !isIntentMap(map)) {
    const ref = String(header.ref ?? '');
    if (!map.stories.includes(ref)) e.push(`story ${ref} is not one of the epic map's stories`);
    const slice = map.slices.find((s) => s.id === header.slice);
    if (!slice) e.push(`story is assigned to slice ${String(header.slice)}, which is not in the epic map`);
    else if (!slice.stories.includes(ref)) e.push(`slice ${slice.id} of the epic map does not include story ${ref}`);
  }
  return e;
}

/** When the DRAFT add-on is on, the epic records the architecture check against DRAFT, with gaps listed. */
export function checkDraftArchitecture(kind: 'story' | 'epic', header: Record<string, unknown>, ctx: EpicContext, fleet: FleetConfig): string[] {
  // No fleet configuration given at all: nothing to check against (unchanged behaviour).
  if (fleet === FLEET_DEFAULTS) return [];
  // A fleet configuration that has DRAFT off: DRAFT is required, so this fails until a drafting table is named.
  if (!isDraftAddonOn(fleet)) return [DRAFT_REQUIRED_MESSAGE];
  const epic = kind === 'epic' ? header : ctx.epic;
  if (!epic) return [];
  const recorded = epic.draft_architecture_check;
  if (typeof recorded !== 'string' || recorded.trim().length < 5 || PLACEHOLDER.test(recorded)) {
    return ['epic records the architecture check against DRAFT, with gaps listed'];
  }
  return [];
}

/** Clean Rev review of the epic's current text. Missing, stale, or foreign records fail closed. */
export function checkEpicReviewRecord(epicRef: string, ctx: EpicContext): string[] {
  const e: string[] = [];
  const review = ctx.review;
  const rev = ctx.rev_identity ?? 'rev';
  if (!review) {
    e.push(`epic ${epicRef} has no clean review record: Rev must review the current epic text before a story is Ready`);
    return e;
  }
  if (review.author !== rev) e.push(`epic ${epicRef} review record is not from the Rev identity`);
  if (review.outcome !== 'pass_to_approval') e.push(`epic ${epicRef} review outcome is ${review.outcome}, not a clean pass to the team`);
  if (!ctx.epic_markdown) e.push(`epic ${epicRef} text was not given: a review record cannot be matched`);
  else if (review.text_sha256 !== hashTicketText(ctx.epic_markdown)) {
    e.push(`epic ${epicRef} review is stale: the epic text changed after the review`);
  }
  return e;
}

/**
 * Readiness that starts the epic review: fields, a valid map, and the product lens unless the team approved the intent map.
 * Team approval and a clean review come after the review, so they are not required here.
 */
export function checkEpicReadyForReview(header: Record<string, unknown>, config: ProductConfig = DEFAULTS, ctx: EpicContext = {}): DorResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (header.kind !== 'epic') errors.push('ready-for-review applies to an epic');
  errors.push(...validateSchema(loadSchema('epic.schema.json'), header));
  const placeholders = JSON.stringify(header).match(/<[^<>"]+>/g);
  if (placeholders) errors.push(`unfilled template placeholders: ${[...new Set(placeholders)].slice(0, 5).join(' ')}`);
  errors.push(...checkEpicGate('epic', header, ctx, { requireApproval: false, requireReview: false }));
  if (approvedOnItsMap(ctx)) return { ready: errors.length === 0, errors, warnings };
  const version = header.version as number;
  const sigs = ((header.signatures as Signature[] | undefined) ?? []).filter((s) => s && s.version === version);
  for (const rule of config.dor.signers) {
    const needed = rule.lenses.filter((l) => l === 'product');
    if (!needed.length) continue;
    for (const lens of needed) {
      const signers = new Set(sigs.filter((s) => s.role === rule.role && s.lenses?.includes(lens)).map((s) => s.signer));
      if (signers.size < rule.min) errors.push(`lens ${lens}: needs ${rule.min} signature(s) from ${rule.role} on version ${version}, has ${signers.size}`);
    }
  }
  return { ready: errors.length === 0, errors, warnings };
}

export function checkStoryMarkdown(markdown: string, config?: ProductConfig, ctx?: EpicContext, fleet?: FleetConfig): DorResult {
  try { return checkStory(parseFrontMatter(markdown), config, ctx, fleet); }
  catch (err) { return { ready: false, errors: [(err as Error).message], warnings: [] }; }
}
