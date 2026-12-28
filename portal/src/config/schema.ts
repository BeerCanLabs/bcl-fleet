// Per-product configuration: types, code defaults and validation.
// Source of truth is process/tunables.md; this file must match it.

export const LENSES = ['product', 'design', 'architecture', 'security', 'testability'] as const;
export type Lens = (typeof LENSES)[number];
export type ModelTier = 'economy' | 'standard' | 'premium';
export type Dial = 'standard' | 'strict';
export type UxVerdictPolicy = 'required' | 'advisory';

export interface SignerRule { role: string; lenses: Lens[]; min: number }

/** Optional UX Designer settings. The role is off when `fleet.uxDesigner` is null. */
export interface UxDesignerConfig {
  name: string;
  /** Instance model id. Null until the product or instance chooses one. */
  model: string | null;
  /** Required vs advisory is still undecided. Null until the product owner chooses. */
  verdict: UxVerdictPolicy | null;
}
export type QaRelativeToReview = 'before-review' | 'after-review' | 'parallel';

export interface ProductConfig {
  review: {
    dial: Dial;
    juror_count: number;
    juror_model_tier: ModelTier;
    rev_model_tier: ModelTier;
    require_distinct_juror_models: boolean;
    max_retry_loops: number;
    keep_threshold: { blocker: number; bug: number };
    diff_split_limit_bytes: number;
    juror_timeout_seconds: number;
    /** null = juror_count. A failed juror review never shrinks the panel. */
    min_juror_reviews: number | null;
    round_budget_usd: number | null;
  };
  /** duration_hours is null unless the product owner set a time box for one phase. There is no preset length. */
  phase: { duration_hours: number | null; budget_usd: number | null; budget_warn_pct: number };
  /** How many stories of the product may be in progress at once, and when Flo checks on one it has not heard of. */
  stories: { max_parallel: number; check_after_minutes: number };
  dor: { template: string; signers: SignerRule[]; allow_same_person_multiple_roles: boolean };
  /** Roles whose approval of a grooming item counts. See process/approval.md. */
  approval_rule: { roles: string[] };
  /** Whether the product deploys, and to which single environment (v1 default: DevSpace). Promotion is out of v1. */
  deploy: { enabled: boolean; environment: string };
  repos: { max_per_product: number };
  agents: { optional: string[] };
  /** Optional UX Designer. Off when unset (`null`). When set, grooming uses process/ux-grooming.md. */
  fleet: { uxDesigner: UxDesignerConfig | null };
  qa: {
    load: {
      smoke_vus: number;
      smoke_duration_seconds: number;
      load_vus: number;
      load_duration_seconds: number;
      performance_vus: number;
      performance_duration_seconds: number;
      max_vus: number;
      max_duration_seconds: number;
      max_rps: number;
      p95_ms: number;
      error_rate: number;
      allowed_hosts: string[];
    };
    browser: { check_timeout_seconds: number; run_timeout_seconds: number };
    /** QA tunables. null means the decision is still open (process/qa-contract.md). */
    relative_to_review: QaRelativeToReview | null;
    failure_counts_toward_send_back_limit: boolean | null;
    model_tier: ModelTier | null;
  };
  /** Recovery after un-pause: how many products one run may touch, and how many open PRs per repo. */
  recovery: { products_per_run: number; prs_per_repo: number };
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends Array<unknown> ? T[K] : T[K] extends object | null ? DeepPartial<T[K]> : T[K] };
export type ConfigOverrides = Omit<DeepPartial<ProductConfig>, 'fleet'> & {
  /** `uxDesigner` also accepts #46's spelling: true/false or an agent id. */
  fleet?: { uxDesigner?: DeepPartial<UxDesignerConfig> | boolean | string | null };
};

export const DEFAULTS: ProductConfig = Object.freeze({
  review: {
    dial: 'standard',
    juror_count: 3,
    juror_model_tier: 'economy',
    rev_model_tier: 'premium',
    require_distinct_juror_models: true,
    max_retry_loops: 3,
    keep_threshold: { blocker: 1, bug: 2 },
    diff_split_limit_bytes: 60_000,
    juror_timeout_seconds: 600,
    min_juror_reviews: null,
    round_budget_usd: null,
  },
  phase: { duration_hours: null, budget_usd: null, budget_warn_pct: 80 },
  stories: { max_parallel: 2, check_after_minutes: 60 },
  dor: {
    template: 'story-v1',
    signers: [
      { role: 'product_owner', lenses: ['product', 'design'], min: 1 },
      { role: 'tech_lead', lenses: ['architecture', 'security', 'testability'], min: 1 },
    ],
    allow_same_person_multiple_roles: false,
  },
  approval_rule: { roles: ['product_owner'] },
  deploy: { enabled: true, environment: 'devspace' },
  repos: { max_per_product: 1 },
  agents: { optional: [] },
  fleet: { uxDesigner: null },
  qa: {
    load: {
      smoke_vus: 1,
      smoke_duration_seconds: 2,
      load_vus: 5,
      load_duration_seconds: 5,
      performance_vus: 8,
      performance_duration_seconds: 8,
      max_vus: 20,
      max_duration_seconds: 30,
      max_rps: 50,
      p95_ms: 500,
      error_rate: 0.01,
      allowed_hosts: [],
    },
    browser: { check_timeout_seconds: 30, run_timeout_seconds: 180 },
    relative_to_review: null,
    failure_counts_toward_send_back_limit: null,
    model_tier: null,
  },
  recovery: { products_per_run: 1, prs_per_repo: 20 },
}) as ProductConfig;

/** True when the product has a UX Designer configured (`fleet.uxDesigner` is on). Off when unset. */
export function uxDesignerConfigured(c: ProductConfig): boolean {
  const v = c.fleet?.uxDesigner as unknown;
  if (v === true) return true;
  if (typeof v === 'string' && v.trim().length > 0) return true;
  if (v && typeof v === 'object') return true;
  return false;
}

const TIERS: ModelTier[] = ['economy', 'standard', 'premium'];
const DIALS: Dial[] = ['standard', 'strict'];
const QA_POSITIONS: QaRelativeToReview[] = ['before-review', 'after-review', 'parallel'];
const KNOWN_OPTIONAL_AGENTS = ['archie', 'tessa'];
const UX_DESIGNER_KEYS = ['name', 'model', 'verdict'] as const;
const UX_VERDICTS: Array<UxVerdictPolicy | null> = ['required', 'advisory', null];
export const UX_DESIGNER_DEFAULT_NAME = 'UX Designer';

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Overrides on top of defaults. Arrays replace, objects merge. Unknown keys are kept so validation can reject them. */
export function resolveConfig(overrides: ConfigOverrides = {}, base: ProductConfig = DEFAULTS): ProductConfig {
  const merge = (a: unknown, b: unknown): unknown => {
    if (b === undefined) return structuredClone(a);
    if (isPlainObject(a) && isPlainObject(b)) {
      const out: Record<string, unknown> = {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = merge(a[k], b[k]);
      return out;
    }
    return structuredClone(b);
  };
  const resolved = merge(base, overrides) as ProductConfig;
  // Accept #46's spelling: `true` or an agent id means on (becomes the default object, keeping the
  // agent id as the name); `false` means off (null).
  const rawUx = resolved.fleet?.uxDesigner as unknown;
  if (rawUx === true) resolved.fleet.uxDesigner = {} as UxDesignerConfig;
  else if (rawUx === false) resolved.fleet.uxDesigner = null;
  else if (typeof rawUx === 'string')
    resolved.fleet.uxDesigner = (rawUx.trim() ? { name: rawUx.trim() } : {}) as UxDesignerConfig;
  if (resolved.fleet?.uxDesigner && isPlainObject(resolved.fleet.uxDesigner)) {
    const u = resolved.fleet.uxDesigner as Record<string, unknown>;
    resolved.fleet.uxDesigner = {
      ...u,
      name: typeof u.name === 'string' && u.name.trim() ? u.name : UX_DESIGNER_DEFAULT_NAME,
      model: u.model === undefined ? null : u.model,
      verdict: u.verdict === undefined ? null : u.verdict,
    } as UxDesignerConfig;
  }
  return resolved;
}

/** UX Designer is off unless fleet.uxDesigner is configured. */
export function uxDesignerEnabled(c: ProductConfig): boolean {
  return c.fleet?.uxDesigner != null;
}

/** Keep threshold actually applied: clamped to the juror reviews received (never below 1). */
export function effectiveThreshold(c: ProductConfig, severity: 'blocker' | 'bug', reviewsReceived: number): number {
  return Math.max(1, Math.min(c.review.keep_threshold[severity], reviewsReceived));
}

/** Effective minimum juror reviews for a verdict. A failed review never shrinks the panel. */
export function minJurorReviews(c: ProductConfig): number {
  if (c.review.juror_count === 0) return 0;
  if (c.review.min_juror_reviews !== null) return Math.max(c.review.min_juror_reviews, c.review.juror_count);
  return c.review.juror_count;
}

export function validateConfig(c: ProductConfig): string[] {
  const e: string[] = [];
  const int = (v: unknown, lo: number, hi: number, name: string) => {
    if (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi) e.push(`${name} must be an integer ${lo}-${hi}`);
  };
  const numOrNull = (v: unknown, name: string) => {
    if (v !== null && (typeof v !== 'number' || !(v > 0))) e.push(`${name} must be a positive number or null`);
  };
  // reject unknown keys against DEFAULTS shape
  const walk = (obj: unknown, ref: unknown, path: string) => {
    if (!isPlainObject(obj) || !isPlainObject(ref)) return;
    for (const k of Object.keys(obj)) {
      if (!(k in ref)) e.push(`unknown key ${path}${k}`);
      else walk(obj[k], ref[k], `${path}${k}.`);
    }
  };
  walk(c, DEFAULTS, '');
  if ('sprint' in (c as object)) e.push('sprint.* was renamed phase.* (duration_hours, budget_usd, budget_warn_pct)');

  const r = c.review;
  if ((r.dial as string) === 'docs') e.push('review.dial "docs" is stale: docs-only PRs use the same review plan as every other PR');
  else if (!DIALS.includes(r.dial)) e.push(`review.dial must be one of ${DIALS.join(', ')}`);
  int(r.juror_count, 0, 5, 'review.juror_count');
  if (!TIERS.includes(r.juror_model_tier)) e.push('review.juror_model_tier invalid');
  if (!TIERS.includes(r.rev_model_tier)) e.push('review.rev_model_tier invalid');
  int(r.max_retry_loops, 1, 10, 'review.max_retry_loops');
  int(r.keep_threshold?.blocker, 1, 5, 'review.keep_threshold.blocker');
  int(r.keep_threshold?.bug, 1, 5, 'review.keep_threshold.bug');
  if ('nit' in (r.keep_threshold ?? {})) e.push('review.keep_threshold.nit is not allowed: nits never block');
  int(r.diff_split_limit_bytes, 1_000, 10_000_000, 'review.diff_split_limit_bytes');
  int(r.juror_timeout_seconds, 30, 7_200, 'review.juror_timeout_seconds');
  if (r.min_juror_reviews !== null) int(r.min_juror_reviews, 0, r.juror_count, 'review.min_juror_reviews');
  numOrNull(r.round_budget_usd, 'review.round_budget_usd');

  // null means this phase has no time box. A number is a time box the owner set for one phase.
  if (c.phase.duration_hours !== null && (typeof c.phase.duration_hours !== 'number' || !Number.isFinite(c.phase.duration_hours) || c.phase.duration_hours < 1 || c.phase.duration_hours > 40))
    e.push('phase.duration_hours must be a number from 1 to 40, or null when no time box is set');
  numOrNull(c.phase.budget_usd, 'phase.budget_usd');
  int(c.phase.budget_warn_pct, 1, 100, 'phase.budget_warn_pct');
  int(c.stories?.max_parallel, 1, 20, 'stories.max_parallel');
  int(c.stories?.check_after_minutes, 5, 1_440, 'stories.check_after_minutes');

  if (!Array.isArray(c.dor.signers) || c.dor.signers.length === 0) e.push('dor.signers must list at least one signer');
  else {
    const covered = new Set<string>();
    c.dor.signers.forEach((s, i) => {
      if (!s.role || typeof s.role !== 'string') e.push(`dor.signers[${i}].role required`);
      if (!Number.isInteger(s.min) || s.min < 1) e.push(`dor.signers[${i}].min must be >= 1`);
      for (const l of s.lenses ?? []) {
        if (!(LENSES as readonly string[]).includes(l)) e.push(`dor.signers[${i}] unknown lens ${l}`);
        covered.add(l);
      }
    });
    for (const l of LENSES) if (!covered.has(l)) e.push(`dor.signers does not cover lens ${l}`);
  }
  if (!Array.isArray(c.approval_rule?.roles) || c.approval_rule.roles.length === 0)
    e.push('approval_rule.roles must list at least one role');
  else {
    const seen = new Set<string>();
    c.approval_rule.roles.forEach((role, i) => {
      if (!role || typeof role !== 'string') e.push(`approval_rule.roles[${i}] must be a non-empty string`);
      else if (seen.has(role)) e.push(`approval_rule.roles duplicate ${role}`);
      else seen.add(role);
    });
  }
  if (typeof c.deploy.enabled !== 'boolean') e.push('deploy.enabled must be a boolean');
  // Environment is always a lowercase slug so toggling enabled later stays valid.
  // v1 default is 'devspace'; other slugs name the product's single environment. Promotion is out of v1.
  if (typeof c.deploy.environment !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/.test(c.deploy.environment))
    e.push('deploy.environment must be a lowercase slug (e.g. devspace)');
  if (c.deploy.enabled && (typeof c.deploy.environment !== 'string' || c.deploy.environment.length === 0))
    e.push('deploy.environment is required when deploy.enabled is true');

  int(c.repos.max_per_product, 1, 50, 'repos.max_per_product');
  for (const a of c.agents.optional ?? []) if (!KNOWN_OPTIONAL_AGENTS.includes(a)) e.push(`agents.optional unknown agent ${a}`);
  // #46 wrote fleet.uxDesigner as true/false or an agent id; #49 and later drafts use an object
  // { name, model, verdict }. resolveConfig turns #46's form into the object form, so only the
  // object form (or null when off) reaches validation.
  const ux: unknown = c.fleet?.uxDesigner;
  if (ux !== null && ux !== undefined) {
    if (!isPlainObject(ux)) e.push('fleet.uxDesigner must be an object or null');
    else {
      for (const k of Object.keys(ux)) {
        if (!(UX_DESIGNER_KEYS as readonly string[]).includes(k)) e.push(`unknown key fleet.uxDesigner.${k}`);
      }
      if (typeof ux.name !== 'string' || ux.name.trim().length < 1 || ux.name.length > 80)
        e.push('fleet.uxDesigner.name must be a 1-80 character string');
      if (ux.model !== null && (typeof ux.model !== 'string' || ux.model.trim().length < 1 || ux.model.length > 120))
        e.push('fleet.uxDesigner.model must be a model id string or null');
      if (!UX_VERDICTS.includes(ux.verdict as UxVerdictPolicy | null))
        e.push('fleet.uxDesigner.verdict must be required, advisory, or null while undecided');
    }
  }

  const load = c.qa?.load;
  if (!load) e.push('qa.load is required');
  else {
    int(load.smoke_vus, 1, load.max_vus, 'qa.load.smoke_vus');
    int(load.load_vus, 1, load.max_vus, 'qa.load.load_vus');
    int(load.performance_vus, 1, load.max_vus, 'qa.load.performance_vus');
    int(load.max_vus, 1, 100, 'qa.load.max_vus');
    const dur = (v: unknown, name: string, hi: number) => {
      if (typeof v !== 'number' || !(v > 0) || v > hi) e.push(`${name} must be a number > 0 and <= ${hi}`);
    };
    dur(load.smoke_duration_seconds, 'qa.load.smoke_duration_seconds', load.max_duration_seconds);
    dur(load.load_duration_seconds, 'qa.load.load_duration_seconds', load.max_duration_seconds);
    dur(load.performance_duration_seconds, 'qa.load.performance_duration_seconds', load.max_duration_seconds);
    dur(load.max_duration_seconds, 'qa.load.max_duration_seconds', 120);
    int(load.max_rps, 1, 500, 'qa.load.max_rps');
    if (typeof load.p95_ms !== 'number' || !(load.p95_ms > 0)) e.push('qa.load.p95_ms must be a positive number');
    if (typeof load.error_rate !== 'number' || load.error_rate < 0 || load.error_rate > 1) e.push('qa.load.error_rate must be between 0 and 1');
    if (!Array.isArray(load.allowed_hosts) || load.allowed_hosts.some((h) => typeof h !== 'string')) {
      e.push('qa.load.allowed_hosts must be a list of host names');
    }
  }

  const qt = c.qa;
  if (qt.relative_to_review !== null && !QA_POSITIONS.includes(qt.relative_to_review))
    e.push(`qa.relative_to_review must be one of ${QA_POSITIONS.join(', ')}, or null while the decision is open`);
  if (qt.failure_counts_toward_send_back_limit !== null && typeof qt.failure_counts_toward_send_back_limit !== 'boolean')
    e.push('qa.failure_counts_toward_send_back_limit must be a boolean, or null while the decision is open');
  if (qt.model_tier !== null && !TIERS.includes(qt.model_tier))
    e.push('qa.model_tier must be a model tier, or null while the decision is open');

  int(c.qa?.browser?.check_timeout_seconds, 1, 300, 'qa.browser.check_timeout_seconds');
  int(c.qa?.browser?.run_timeout_seconds, 1, 1800, 'qa.browser.run_timeout_seconds');
  int(c.recovery?.products_per_run, 1, 20, 'recovery.products_per_run');
  int(c.recovery?.prs_per_repo, 1, 100, 'recovery.prs_per_repo');
  return e;
}
