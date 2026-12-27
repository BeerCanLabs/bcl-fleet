// UX grooming (process/ux-grooming.md). Deterministic: classify a new-screen story, wake when
// fleet.uxDesigner is set, and write Given/When/Then UX criteria plus a mockup request onto the story.

import { stringify } from 'yaml';
import { parseLimitedYaml } from '../limited-yaml.ts';
import { type ProductConfig, DEFAULTS, uxDesignerEnabled } from '../config/schema.ts';
import { assertNoSecrets } from '../secrets/detect.ts';

export interface UxCriterion {
  id: string;
  given: string;
  when: string;
  then: string;
  verify: 'e2e';
  evidence?: string;
}

export interface MockupRequest {
  screen: string;
  reason: string;
  status: 'requested' | 'fulfilled';
}

export interface GroomResult {
  woke: boolean;
  skipped: string | null;
  markdown: string;
  criteria: UxCriterion[];
  mockup_request: MockupRequest | null;
}

const NEW_SCREEN = /\b(?:adds?|adding)\s+(?:a\s+)?new\s+(?:screen|page)\b|\bnew\s+(?:screen|page)\b/i;
const NO_UI = /^\s*no user-facing change\s*$/i;
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function textOf(header: Record<string, unknown>): string {
  const scope = asRecord(header.scope);
  const lenses = asRecord(header.lenses);
  const inn = Array.isArray(scope?.in) ? (scope!.in as unknown[]).map(String).join(' ') : '';
  return [header.title, header.goal, lenses?.design, inn].map((x) => String(x ?? '')).join('\n');
}

/** True when the story adds a new screen (process/ux-grooming.md). */
export function addsNewScreen(header: Record<string, unknown>): boolean {
  const ui = asRecord(header.ui);
  if (ui?.new_screen === true) return true;
  const lenses = asRecord(header.lenses);
  if (typeof lenses?.design === 'string' && NO_UI.test(lenses.design) && ui?.new_screen !== true) return false;
  return NEW_SCREEN.test(textOf(header));
}

export function screenName(header: Record<string, unknown>): string {
  const ui = asRecord(header.ui);
  if (typeof ui?.screen === 'string' && ui.screen.trim()) return ui.screen.trim();
  const title = String(header.title ?? '').trim();
  return title || 'new screen';
}

/** Flo wakes the UX Designer only when the role is configured and the story adds a new screen. */
export function shouldWakeUxDesigner(header: Record<string, unknown>, config: ProductConfig = DEFAULTS): boolean {
  return uxDesignerEnabled(config) && addsNewScreen(header);
}

function nextAcId(existing: Array<Record<string, unknown>>): string {
  let max = 0;
  for (const ac of existing) {
    const m = /^AC(\d+)$/.exec(String(ac.id ?? ''));
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `AC${max + 1}`;
}

function sameCriterion(a: Record<string, unknown>, b: UxCriterion): boolean {
  return String(a.given) === b.given && String(a.when) === b.when && String(a.then) === b.then;
}

/** Deterministic UX criteria for a new screen. Each maps to a browser test (`verify: e2e`). */
export function uxCriteriaFor(header: Record<string, unknown>): UxCriterion[] {
  const screen = screenName(header);
  const existing = ((header.acceptance_criteria as Array<Record<string, unknown>> | undefined) ?? []);
  const ux = asRecord(header.ux);
  const prior = Array.isArray(ux?.criteria) ? (ux!.criteria as Array<Record<string, unknown>>) : [];
  const pool = [...existing, ...prior];
  const open: UxCriterion = {
    id: '',
    given: `${screen} is available`,
    when: `a user opens ${screen}`,
    then: `${screen} is visible and shows its primary content`,
    verify: 'e2e',
    evidence: `browser test: ${screen} renders`,
  };
  const criteria: UxCriterion[] = [open];
  const scope = asRecord(header.scope);
  const inn = Array.isArray(scope?.in) ? (scope!.in as unknown[]).map(String).join(' ') : '';
  if (/\bempty\b/i.test(inn) || /\bempty\b/i.test(String(asRecord(header.lenses)?.design ?? ''))) {
    criteria.push({
      id: '',
      given: `${screen} has no items to show`,
      when: `a user opens ${screen}`,
      then: `${screen} shows its empty state`,
      verify: 'e2e',
      evidence: `browser test: ${screen} empty state`,
    });
  }
  for (const c of criteria) {
    const found = pool.find((p) => sameCriterion(p, c) && /^AC[0-9]+$/.test(String(p.id ?? '')));
    c.id = found ? String(found.id) : nextAcId(pool);
    pool.push(c as unknown as Record<string, unknown>);
  }
  return criteria;
}

export function mockupRequestFor(header: Record<string, unknown>): MockupRequest {
  const ux = asRecord(header.ux);
  const prior = asRecord(ux?.mockup_request);
  if (prior && typeof prior.screen === 'string' && prior.screen && typeof prior.reason === 'string' && (prior.status === 'requested' || prior.status === 'fulfilled')) {
    return { screen: prior.screen, reason: prior.reason, status: prior.status };
  }
  return { screen: screenName(header), reason: 'new screen', status: 'requested' };
}

function upsertBody(body: string, criteria: UxCriterion[], mockup: MockupRequest): string {
  const section = [
    '## UX grooming',
    '',
    'UX acceptance criteria (browser tests):',
    '',
    ...criteria.map((c) => `- **${c.id}.** Given ${c.given}, when ${c.when}, then ${c.then}. *(verify: e2e)*`),
    '',
    `Mockup request: ${mockup.screen} (${mockup.reason}, ${mockup.status}).`,
    '',
  ].join('\n');
  if (/^## UX grooming\s*$/m.test(body)) {
    return body.replace(/## UX grooming\n[\s\S]*?(?=\n## |\n*$)/, section.trimEnd() + '\n');
  }
  const trimmed = body.replace(/\s*$/, '');
  return `${trimmed}${trimmed ? '\n\n' : ''}${section}`;
}

function parseHeader(markdown: string): Record<string, unknown> {
  const m = FRONT.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parseLimitedYaml(m[1] ?? '');
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

function splitMarkdown(markdown: string): { header: Record<string, unknown>; body: string } {
  const m = FRONT.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  return { header: parseHeader(markdown), body: markdown.slice(m[0].length) };
}

function renderMarkdown(header: Record<string, unknown>, body: string): string {
  return `---\n${stringify(header).trimEnd()}\n---\n${body.startsWith('\n') ? body : `\n${body}`}`;
}

/**
 * Apply UX grooming to a story. When the UX Designer is not configured, or the story does not add a new
 * screen, the markdown is returned unchanged.
 */
export function applyUxGrooming(markdown: string, config: ProductConfig = DEFAULTS): GroomResult {
  const { header, body } = splitMarkdown(markdown);
  assertNoSecrets(header);
  if (!uxDesignerEnabled(config)) {
    return { woke: false, skipped: 'fleet.uxDesigner is unset', markdown, criteria: [], mockup_request: null };
  }
  if (!addsNewScreen(header)) {
    return { woke: false, skipped: 'story does not add a new screen', markdown, criteria: [], mockup_request: null };
  }

  const criteria = uxCriteriaFor(header);
  const mockup = mockupRequestFor(header);
  const ac = ([...((header.acceptance_criteria as Array<Record<string, unknown>> | undefined) ?? [])]);
  let changed = false;
  for (const c of criteria) {
    if (!ac.some((a) => sameCriterion(a, c))) {
      ac.push({ ...c });
      changed = true;
    }
  }
  const ux = asRecord(header.ux) ?? {};
  const priorCriteria = Array.isArray(ux.criteria) ? ux.criteria : [];
  const priorMockup = asRecord(ux.mockup_request);
  if (JSON.stringify(priorCriteria) !== JSON.stringify(criteria)) changed = true;
  if (!priorMockup || priorMockup.screen !== mockup.screen || priorMockup.status !== mockup.status) changed = true;

  header.acceptance_criteria = ac;
  header.ux = { criteria, mockup_request: mockup };
  const ui = asRecord(header.ui) ?? {};
  header.ui = { ...ui, new_screen: true, screen: screenName(header) };
  if (changed && typeof header.version === 'number') header.version = header.version + 1;

  const nextBody = upsertBody(body, criteria, mockup);
  const next = renderMarkdown(header, nextBody);
  assertNoSecrets(next);
  return { woke: true, skipped: null, markdown: next, criteria, mockup_request: mockup };
}

/** DoR errors for UX grooming. Empty when the UX Designer is unset or the story is not a new screen. */
export function checkUxGrooming(header: Record<string, unknown>, config: ProductConfig = DEFAULTS): string[] {
  if (!uxDesignerEnabled(config) || !addsNewScreen(header)) return [];
  const e: string[] = [];
  const ux = asRecord(header.ux);
  const criteria = Array.isArray(ux?.criteria) ? (ux!.criteria as Array<Record<string, unknown>>) : [];
  if (criteria.length === 0) e.push('UX grooming: new-screen story needs Given/When/Then UX acceptance criteria');
  for (const c of criteria) {
    if (!c.given || !c.when || !c.then) e.push(`${String(c.id ?? 'UX')}: UX criterion must be Given/When/Then`);
    if (c.verify !== 'e2e') e.push(`${String(c.id ?? 'UX')}: UX criterion must map to a browser test (verify: e2e)`);
  }
  const ac = ((header.acceptance_criteria as Array<Record<string, unknown>> | undefined) ?? []);
  for (const c of criteria) {
    if (!ac.some((a) => sameCriterion(a, c as unknown as UxCriterion) && a.verify === 'e2e'))
      e.push(`${String(c.id ?? 'UX')}: UX criterion must also appear in acceptance_criteria with verify e2e`);
  }
  const mockup = asRecord(ux?.mockup_request);
  if (!mockup || typeof mockup.screen !== 'string' || !mockup.screen)
    e.push('UX grooming: new-screen story needs a mockup request for the new screen');
  else if (mockup.status !== 'requested' && mockup.status !== 'fulfilled')
    e.push('UX grooming: mockup request status must be requested or fulfilled');
  return e;
}
