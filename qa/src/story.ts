import { parse } from 'yaml';
import type { AcceptanceCriterion, BrowserStep, StoryHeader } from './types.ts';

const ACTIONS = new Set(['goto', 'click', 'fill', 'expect_text', 'expect_visible', 'expect_url']);

export function parseFrontMatter(markdown: string): Record<string, unknown> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(markdown);
  if (!m) throw new Error('no YAML front matter header');
  const data = parse(m[1] ?? '') as unknown;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('front matter is not a mapping');
  return data as Record<string, unknown>;
}

function asStep(raw: unknown, criterionId: string, index: number): BrowserStep {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${criterionId}: browser[${index}] must be a mapping`);
  }
  const step = raw as Record<string, unknown>;
  const action = String(step.action ?? '');
  if (!ACTIONS.has(action)) throw new Error(`${criterionId}: browser[${index}] unknown action ${action || '(missing)'}`);
  return {
    action: action as BrowserStep['action'],
    path: step.path === undefined ? undefined : String(step.path),
    selector: step.selector === undefined ? undefined : String(step.selector),
    value: step.value === undefined ? undefined : String(step.value),
    text: step.text === undefined ? undefined : String(step.text),
  };
}

export function parseStory(markdown: string): StoryHeader {
  const header = parseFrontMatter(markdown);
  const page = header.layer === 'frontend';
  const raw = header.acceptance_criteria;
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('story has no acceptance_criteria');
  const acceptance_criteria: AcceptanceCriterion[] = raw.map((item, i) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`acceptance_criteria[${i}] must be a mapping`);
    const ac = item as Record<string, unknown>;
    const id = String(ac.id ?? `AC${i + 1}`);
    const browser = Array.isArray(ac.browser) ? ac.browser.map((step, j) => asStep(step, id, j)) : undefined;
    return {
      id,
      given: String(ac.given ?? ''),
      when: String(ac.when ?? ''),
      then: String(ac.then ?? ''),
      verify: String(ac.verify ?? ''),
      evidence: ac.evidence === undefined ? undefined : String(ac.evidence),
      browser,
      ...(page ? { page } : {}),
    };
  });
  return {
    ref: header.ref === undefined ? undefined : String(header.ref),
    title: header.title === undefined ? undefined : String(header.title),
    acceptance_criteria,
  };
}

const PATH = /(?:^|[\s"'`(])(\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*)/;
const QUOTED = /"([^"]+)"|'([^']+)'/g;

export function extractPath(text: string): string | undefined {
  const m = PATH.exec(text);
  return m?.[1];
}

export function extractQuoted(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(QUOTED)) {
    const value = m[1] ?? m[2];
    if (value) out.push(value);
  }
  return out;
}

export function isUiCriterion(ac: AcceptanceCriterion): boolean {
  if (ac.browser?.length) return true;
  const verify = ac.verify.toLowerCase();
  if (verify === 'e2e' || verify === 'visual' || verify === 'ui' || verify === 'browser') return true;
  if (verify === 'manual' && (ac.page || extractQuoted(ac.then).length > 0 || extractPath(ac.when) || extractPath(ac.given))) return true;
  return false;
}

/** Turn one acceptance criterion into browser steps. Explicit `browser` steps win. */
export function deriveSteps(ac: AcceptanceCriterion): BrowserStep[] {
  if (ac.browser?.length) return ac.browser;
  const steps: BrowserStep[] = [];
  const path = extractPath(ac.when) ?? extractPath(ac.given) ?? '/';
  steps.push({ action: 'goto', path });
  for (const text of extractQuoted(ac.then)) steps.push({ action: 'expect_text', text });
  if (/\bvisible\b/i.test(ac.then) && extractQuoted(ac.then).length === 0) {
    steps.push({ action: 'expect_text', text: ac.then });
  }
  // The story names nothing to look for: at least the page has to show something, not only to answer.
  if (steps.length === 1) steps.push({ action: 'expect_visible', selector: 'body' });
  return steps;
}

export function criterionText(ac: AcceptanceCriterion): string {
  return `Given ${ac.given}, when ${ac.when}, then ${ac.then}`;
}
