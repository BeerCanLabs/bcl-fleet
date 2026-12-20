// Deterministic size check for ad hoc small work. Archie supplies the assessment;
// this table sizes and routes it so the result does not depend on which model read the request.
// Start check is a later step on this path and is not performed here.

export const SCOPES = ['single-change', 'multi-change', 'cross-repo'] as const;
export const EFFORTS = ['hours', 'days', 'weeks'] as const;
export const RISKS = ['low', 'medium', 'high'] as const;
export const SIZES = ['S', 'M', 'L', 'XL'] as const;
export const SIZE_ROUTES = ['one-story', 'grooming'] as const;

export type Scope = (typeof SCOPES)[number];
export type Effort = (typeof EFFORTS)[number];
export type Risk = (typeof RISKS)[number];
export type Size = (typeof SIZES)[number];
export type SizeRoute = (typeof SIZE_ROUTES)[number];

export interface SizeAssessment {
  scope?: unknown;
  effort?: unknown;
  risk?: unknown;
  rationale?: unknown;
  splitSuggested?: unknown;
}

export interface SizeCheck {
  checkedBy: 'archie';
  scope: Scope;
  effort: Effort;
  risk: Risk;
  rationale: string;
  splitSuggested: boolean;
  size: Size;
  fitsOneStory: boolean;
  route: SizeRoute;
}

/** XL = more than one repo; L = several changes or weeks; M = one change over days, or high risk; else S. */
export function sizeOf(scope: Scope, effort: Effort, risk: Risk): Size {
  if (scope === 'cross-repo') return 'XL';
  if (scope === 'multi-change' || effort === 'weeks') return 'L';
  if (effort === 'days' || risk === 'high') return 'M';
  return 'S';
}

/** A request fits one story when it is one change (S or M) and Archie did not suggest splitting it. */
export function fitsOneStory(size: Size, splitSuggested: boolean): boolean {
  return !splitSuggested && (size === 'S' || size === 'M');
}

export function routeOf(fits: boolean): SizeRoute {
  return fits ? 'one-story' : 'grooming';
}

export function validateSizeAssessment(input: SizeAssessment): string[] {
  const e: string[] = [];
  if (!(SCOPES as readonly string[]).includes(input.scope as string)) e.push(`scope must be one of ${SCOPES.join(', ')}`);
  if (!(EFFORTS as readonly string[]).includes(input.effort as string)) e.push(`effort must be one of ${EFFORTS.join(', ')}`);
  if (!(RISKS as readonly string[]).includes(input.risk as string)) e.push(`risk must be one of ${RISKS.join(', ')}`);
  if (typeof input.rationale !== 'string' || input.rationale.trim().length < 1) e.push('rationale is required');
  else if (input.rationale.trim().length > 2000) e.push('rationale must be at most 2000 characters');
  if (input.splitSuggested !== undefined && typeof input.splitSuggested !== 'boolean') e.push('splitSuggested must be a boolean');
  return e;
}

export function checkSize(input: SizeAssessment): SizeCheck {
  const errors = validateSizeAssessment(input);
  if (errors.length) {
    const err = new Error(`size_invalid: ${errors.join('; ')}`) as Error & { code: string; errors: string[] };
    err.code = 'size_invalid';
    err.errors = errors;
    throw err;
  }
  const scope = input.scope as Scope;
  const effort = input.effort as Effort;
  const risk = input.risk as Risk;
  const splitSuggested = input.splitSuggested === true;
  const size = sizeOf(scope, effort, risk);
  const fits = fitsOneStory(size, splitSuggested);
  return {
    checkedBy: 'archie',
    scope,
    effort,
    risk,
    rationale: (input.rationale as string).trim(),
    splitSuggested,
    size,
    fitsOneStory: fits,
    route: routeOf(fits),
  };
}
