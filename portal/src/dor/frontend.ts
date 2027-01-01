// Front-end story rules (process/frontend.md). Layer tags, API-contract order, and the extra Done checks.

export const LAYERS = ['frontend', 'backend'] as const;
export type Layer = (typeof LAYERS)[number];
export const CONTRACT_ROLES = ['defines', 'consumes', 'none'] as const;
export type ContractRole = (typeof CONTRACT_ROLES)[number];

const VISUAL_VERIFY = new Set(['visual', 'e2e', 'manual']);
const PREVIEW_LINE = /^Preview:\s+(https:\/\/\S+)/im;
const VISUAL_EVIDENCE = /\b(visual check|browser check|playwright|screenshot|e2e)\b/i;
const A11Y = /\b(accessib\w*|a11y|wcag|keyboard|screen reader)\b/i;
const PREVIEW_LENS = /\b(preview|deploy\w*)\b/i;
const VISUAL_LENS = /\b(visual|browser|playwright|e2e|screenshot)\b/i;

export interface ApiContract {
  role?: string;
  name?: string;
  defined_by?: string;
}

const depMentions = (dependencies: unknown, ref: string): boolean => {
  const n = /^#(\d+)$/.exec(ref)?.[1];
  if (!n) return false;
  const re = new RegExp(`#${n}\\b`);
  return ((dependencies as string[] | undefined) ?? []).some((d) => re.test(String(d)));
};

/** Extra Definition of Ready checks for layer tags, contract order, and front-end stories. */
export function checkStoryLayer(header: Record<string, unknown>): string[] {
  const e: string[] = [];
  const layer = header.layer;
  const contract = (header.api_contract ?? {}) as ApiContract;
  const role = contract.role;

  if (role === 'defines' || role === 'consumes') {
    if (!contract.name || String(contract.name).trim().length < 3) {
      e.push(`api_contract.name is required when role is ${role}`);
    }
  }
  if (role === 'consumes') {
    const definedBy = String(contract.defined_by ?? '');
    if (!/^#[0-9]+$/.test(definedBy)) e.push('api_contract.defined_by is required when role is consumes');
    else if (!depMentions(header.dependencies, definedBy)) {
      e.push(`api_contract.defined_by ${definedBy} must be listed in dependencies (API contract first)`);
    }
  }
  if (role === 'defines' && layer === 'frontend') {
    e.push('a story that defines an API contract is backend; split the UI into its own frontend story');
  }
  if (layer === 'frontend' && role === 'consumes' && !contract.defined_by) {
    e.push('a frontend story that consumes a contract names the backend story that defines it');
  }

  if (layer === 'frontend') {
    const acs = (header.acceptance_criteria as Array<Record<string, string>> | undefined) ?? [];
    if (!acs.some((ac) => VISUAL_VERIFY.has(String(ac.verify ?? '')))) {
      e.push('frontend story needs at least one acceptance criterion verified by visual, e2e, or manual (visual or browser check)');
    }
    const lenses = (header.lenses ?? {}) as Record<string, string>;
    if (!A11Y.test(String(lenses.design ?? ''))) {
      e.push('frontend story Design / UX lens must name accessibility');
    }
    const testability = String(lenses.testability ?? '');
    if (!PREVIEW_LENS.test(testability)) e.push('frontend story Testability lens must say where that check runs: where the product is deployed, or on the preview');
    if (!VISUAL_LENS.test(testability)) e.push('frontend story Testability lens must name the visual or browser check');
  }
  return e;
}

export interface FrontendDoneResult { ok: boolean; errors: string[] }

/** Extra Definition of Done checks for a front-end PR of a product that does not deploy. Where it deploys, Tessa checks the page there. Backend stories pass with no extra items. */
export function checkFrontendDone(layer: unknown, prBody: string): FrontendDoneResult {
  if (layer !== 'frontend') return { ok: true, errors: [] };
  const errors: string[] = [];
  if (!PREVIEW_LINE.test(prBody)) errors.push('frontend PR body must contain a line Preview: https://…');
  if (!VISUAL_EVIDENCE.test(prBody)) errors.push('frontend PR body must link a visual or browser check (visual check, browser check, Playwright, screenshot, or e2e)');
  return { ok: errors.length === 0, errors };
}
