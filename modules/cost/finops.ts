// FinOps cost-estimation engine. Lives in the cost module; core does not import this file.
// Computes model, token, and infrastructure cost estimates and renders the Markdown cost table.
// Role models and prices are required inputs: there is no hard-coded default model or price table.
// Live factory estimates (each agent's configured model and the factory model list) live in estimates.ts.

import { PASSES_PER_STORY } from '../../portal/src/fleet/expected-use.ts';
import { assertDisplayName, finopsName, ledgerEntry } from './names.ts';
import { costOf, expectedTokens, validPrice, type ModelPrice } from './usage.ts';

export const DEFAULT_PASSES_PER_STORY = PASSES_PER_STORY;
export const DEFAULT_P90_PASSES_PER_STORY = 3.0;
export const DEFAULT_P90_BUFFER = 1.15;
export const DEFAULT_INFRA_USD_PER_STORY = 0.14;
export const DEFAULT_INFRA_USD_PER_DEPLOY_POINT = 0.20;

const ROLE_LABELS: Record<string, string> = Object.freeze({
  chiefArchitect: 'Chief Architect',
  finops: 'FinOps',
  conductor: 'Conductor',
  coder: 'Coder',
  reviewer: 'PR Reviewer',
  'juror-1': 'Juror 1',
  'juror-2': 'Juror 2',
  'juror-3': 'Juror 3',
  qa: 'QA Engineer',
  opsLeader: 'Ops Leader',
});

export interface PlanEpic {
  id?: string;
  title?: string;
  story_count?: number;
  deploy_point?: boolean;
  acceptance_criteria?: unknown;
}

export interface EstimatePlan {
  id?: string;
  epics: PlanEpic[];
  finops?: unknown;
  [key: string]: unknown;
}

export interface EstimateOptions {
  stories?: number;
  passesPerStory?: number;
  p90PassesPerStory?: number;
  p90Buffer?: number;
  roleModels?: Record<string, string>;
  modelRates?: Record<string, ModelPrice>;
  infraCostUsd?: number;
  infraUsdPerStory?: number;
  infraUsdPerDeployPoint?: number;
  agent?: string;
  moduleConfig?: unknown;
  config?: { module_config?: { cost?: unknown }; limits?: { cost_budget_usd_per_story?: number } };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const roundN = (val: number, digits: number) =>
  Number((Math.floor(val * (10 ** digits) + 0.5 + 1e-9) / (10 ** digits)).toFixed(digits));
const escMd = (s: unknown) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/\|/g, '\\|')
  .replace(/\r?\n/g, ' ');
const escCode = (s: unknown) => escMd(s).replace(/`/g, "'");
const fmtInt = (n: number) => n.toLocaleString('en-US');
const fmtPasses = (p: number) => (Number.isInteger(p) ? p.toFixed(1) : String(p));

function resolveRate(
  rates: Record<string, ModelPrice>,
  model: string,
  role: string,
) {
  const rate = rates[model];
  if (!isPlainObject(rate) || !validPrice(rate)) {
    throw new Error(`model ${String(model)} has no price (role ${role})`);
  }
  return rate;
}

function validatePlanForEstimation(plan: unknown): asserts plan is EstimatePlan {
  if (!isPlainObject(plan)) throw new TypeError('plan must be an object');
  if (!Array.isArray(plan.epics) || plan.epics.length === 0) {
    throw new Error('invalid plan: epics must be a non-empty list');
  }
  for (const epic of plan.epics) {
    if (!isPlainObject(epic)) throw new Error('invalid plan: each epic must be an object');
    if (epic.story_count !== undefined
      && (!Number.isInteger(epic.story_count) || (epic.story_count as number) < 1)) {
      throw new Error('invalid plan: story_count must be a positive integer');
    }
  }
}

function computeModelRows({
  stories,
  passesPerStory,
  deployPoints,
  roleModels,
  rates,
}: {
  stories: number;
  passesPerStory: number;
  deployPoints: number;
  roleModels: Record<string, string>;
  rates: Record<string, ModelPrice>;
}) {
  const roles = ['chiefArchitect', 'finops', 'conductor', 'coder', 'reviewer', 'juror-1', 'juror-2', 'juror-3', 'qa', ...(deployPoints > 0 ? ['opsLeader'] : [])];
  let rawModelCost = 0;
  const models = roles.map((role) => {
    const model = roleModels[role];
    if (typeof model !== 'string' || model.length === 0) {
      throw new Error(`missing model assignment for role "${role}"`);
    }
    const rate = resolveRate(rates, model, role);
    const tokens = expectedTokens(role, { stories, passes: passesPerStory, deployPoints });
    const rawCost = costOf(tokens, rate);
    rawModelCost += rawCost;
    return {
      role,
      model,
      input_tokens: tokens.input,
      cached_input_tokens: tokens.cachedInput,
      output_tokens: tokens.output,
      cost_usd: roundN(rawCost, 4),
    };
  });
  return { models, rawModelCost };
}

function moduleConfigFrom(options: EstimateOptions): unknown {
  if (options.moduleConfig !== undefined) return options.moduleConfig;
  return options.config?.module_config?.cost;
}

/** Renders a FinOps estimate object into Markdown. */
export function renderFinopsMarkdown(
  finops: Record<string, unknown>,
  { planId, epicsCount, budgetPerStoryUsd, moduleConfig }: {
    planId?: string;
    epicsCount?: number;
    budgetPerStoryUsd?: number;
    moduleConfig?: unknown;
  } = {},
): string {
  if (!isPlainObject(finops)) throw new TypeError('finops must be an object');
  if (finops.status === 'not-built-estimate-pending') {
    return '**FinOps:** not built, estimate pending.\n';
  }
  if (finops.status !== 'estimated' || typeof finops.estimate !== 'string' || finops.estimate.trim().length === 0) {
    throw new Error('invalid finops object: status "estimated" requires a non-empty estimate');
  }
  const agent = finops.agent !== undefined ? assertDisplayName(finops.agent, 'finops') : finopsName(moduleConfig);
  const heading = planId ? `### FinOps Cost Estimate — \`${escCode(planId)}\`` : '### FinOps Cost Estimate';
  const lines = [
    heading,
    '',
    `**FinOps Reviewer:** ${escMd(agent)}`,
    `**Summary:** ${escMd(finops.estimate)}`,
  ];
  const b = finops.breakdown;
  if (isPlainObject(b) && Array.isArray(b.models) && isPlainObject(b.tokens)) {
    lines.push(
      '',
      '| Role | Model | Input Tokens | From Cache | Output Tokens | Cost (USD) |',
      '|---|---|---:|---:|---:|---:|',
    );
    for (const m of b.models as Array<Record<string, unknown>>) {
      const role = String(m.role);
      const label = ROLE_LABELS[role] ?? role;
      lines.push(`| ${escMd(label)} | \`${escCode(m.model)}\` | ${fmtInt(Number(m.input_tokens))} | ${fmtInt(Number(m.cached_input_tokens ?? 0))} | ${fmtInt(Number(m.output_tokens))} | $${Number(m.cost_usd).toFixed(4)} |`);
    }
    const stories = Number(b.stories);
    const epicNote = Number.isInteger(epicsCount) && (epicsCount as number) > 0
      ? ` across ${epicsCount} epic${epicsCount === 1 ? '' : 's'}`
      : '';
    const deployCount = Number(b.deploy_points ?? 0);
    const deployNote = ` (${deployCount} deploy point${deployCount === 1 ? '' : 's'})`;
    const tokens = b.tokens as Record<string, number>;
    lines.push(
      '',
      `- **Stories:** ${fmtInt(stories)}${epicNote}${deployNote}`,
      `- **Tokens:** ${fmtInt(tokens.input ?? 0)} input + ${fmtInt(tokens.output ?? 0)} output = **${fmtInt(tokens.total ?? 0)} total**`,
      `- **Model Cost (Expected):** $${Number(b.model_cost_usd).toFixed(2)}`,
      `- **Infrastructure Cost:** $${Number(b.infra_cost_usd).toFixed(2)}`,
      `- **Total Expected Budget:** **$${Number(b.total_expected_usd).toFixed(2)}**`,
      `- **P90 Ceiling:** **$${Number(b.total_p90_usd).toFixed(2)}**`,
    );
    if (typeof budgetPerStoryUsd === 'number' && budgetPerStoryUsd > 0) {
      const perStory = roundN(Number(b.model_cost_usd) / stories, 2);
      if (perStory > budgetPerStoryUsd) {
        lines.push(`- **Budget Warning:** Expected model cost per story ($${perStory.toFixed(2)}) exceeds \`limits.cost_budget_usd_per_story\` ($${budgetPerStoryUsd.toFixed(2)}).`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Computes model, token, and infrastructure cost estimates for a plan. */
export function estimatePlanCost(plan: unknown, options: EstimateOptions = {}) {
  validatePlanForEstimation(plan);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object');
  }
  if (options.config !== undefined && !isPlainObject(options.config)) {
    throw new TypeError('options.config must be an object');
  }

  const moduleConfig = moduleConfigFrom(options);
  const agentName = options.agent !== undefined
    ? assertDisplayName(options.agent, 'finops')
    : finopsName(moduleConfig);

  const defaultStories = plan.epics.reduce(
    (sum, epic) => sum + (epic.story_count ?? 1),
    0,
  );
  const stories = options.stories !== undefined ? options.stories : defaultStories;
  if (!Number.isInteger(stories) || stories < 1) {
    throw new TypeError('options.stories must be a positive integer');
  }
  const storyCount = stories;

  const passesPerStory = options.passesPerStory !== undefined ? options.passesPerStory : DEFAULT_PASSES_PER_STORY;
  if (typeof passesPerStory !== 'number' || !Number.isFinite(passesPerStory) || passesPerStory < 1) {
    throw new TypeError('options.passesPerStory must be a number >= 1');
  }

  const defaultP90Passes = Math.max(passesPerStory, DEFAULT_P90_PASSES_PER_STORY);
  const p90PassesPerStory = options.p90PassesPerStory !== undefined ? options.p90PassesPerStory : defaultP90Passes;
  if (typeof p90PassesPerStory !== 'number' || !Number.isFinite(p90PassesPerStory) || p90PassesPerStory < passesPerStory) {
    throw new TypeError('options.p90PassesPerStory must be a number >= passesPerStory');
  }

  const p90Buffer = options.p90Buffer !== undefined ? options.p90Buffer : DEFAULT_P90_BUFFER;
  if (typeof p90Buffer !== 'number' || !Number.isFinite(p90Buffer) || p90Buffer < 1) {
    throw new TypeError('options.p90Buffer must be a number >= 1');
  }

  if (!isPlainObject(options.roleModels)) {
    throw new TypeError('options.roleModels is required: each role model comes from live configuration, not a default table');
  }
  if (!isPlainObject(options.modelRates)) {
    throw new TypeError('options.modelRates is required: prices come from the factory model list, not a default table');
  }

  const roleModels = options.roleModels as Record<string, string>;
  const rates = options.modelRates as Record<string, ModelPrice>;
  const deployPoints = plan.epics.filter((e) => e.deploy_point === true).length;

  const { models, rawModelCost } = computeModelRows({
    stories: storyCount,
    passesPerStory,
    deployPoints,
    roleModels,
    rates,
  });
  const { rawModelCost: rawP90ModelCost } = computeModelRows({
    stories: storyCount,
    passesPerStory: p90PassesPerStory,
    deployPoints,
    roleModels,
    rates,
  });

  const inputTokens = models.reduce((s, m) => s + m.input_tokens, 0);
  const outputTokens = models.reduce((s, m) => s + m.output_tokens, 0);
  const totalTokens = inputTokens + outputTokens;

  let rawInfraCost: number;
  if (options.infraCostUsd !== undefined) {
    if (typeof options.infraCostUsd !== 'number' || !Number.isFinite(options.infraCostUsd) || options.infraCostUsd < 0) {
      throw new TypeError('options.infraCostUsd must be a non-negative number');
    }
    rawInfraCost = options.infraCostUsd;
  } else {
    const perStory = options.infraUsdPerStory ?? DEFAULT_INFRA_USD_PER_STORY;
    const perDeploy = options.infraUsdPerDeployPoint ?? DEFAULT_INFRA_USD_PER_DEPLOY_POINT;
    if (typeof perStory !== 'number' || !Number.isFinite(perStory) || perStory < 0
      || typeof perDeploy !== 'number' || !Number.isFinite(perDeploy) || perDeploy < 0) {
      throw new TypeError('infraUsdPerStory and infraUsdPerDeployPoint must be non-negative numbers');
    }
    rawInfraCost = storyCount * perStory + deployPoints * perDeploy;
  }

  const modelCostUsd = roundN(rawModelCost, 2);
  const infraCostUsd = roundN(rawInfraCost, 2);
  const totalExpectedUsd = roundN(rawModelCost + rawInfraCost, 2);
  const totalP90Usd = roundN(rawP90ModelCost * p90Buffer + rawInfraCost, 2);

  const storyNoun = storyCount === 1 ? 'story' : 'stories';
  const mTok = (totalTokens / 1_000_000).toFixed(2);
  const estimate = `${storyCount} ${storyNoun} (~${fmtPasses(passesPerStory)} passes/story, ${mTok}M tokens): $${totalExpectedUsd.toFixed(2)} expected ($${modelCostUsd.toFixed(2)} models + $${infraCostUsd.toFixed(2)} infra), $${totalP90Usd.toFixed(2)} P90`;

  const breakdown = {
    models,
    tokens: {
      input: inputTokens,
      output: outputTokens,
      total: totalTokens,
    },
    stories: storyCount,
    passes_per_story: passesPerStory,
    deploy_points: deployPoints,
    model_cost_usd: modelCostUsd,
    infra_cost_usd: infraCostUsd,
    total_expected_usd: totalExpectedUsd,
    total_p90_usd: totalP90Usd,
  };

  const finops = {
    status: 'estimated' as const,
    agent: agentName,
    estimate,
    breakdown,
  };

  const budgetPerStoryUsd = options.config?.limits?.cost_budget_usd_per_story;
  const budgetExceeded = typeof budgetPerStoryUsd === 'number' && budgetPerStoryUsd > 0
    ? roundN(modelCostUsd / storyCount, 2) > budgetPerStoryUsd
    : undefined;

  const ledgerBase = ledgerEntry({
    action: 'plan-cost-estimated',
    moduleConfig,
    planId: plan.id,
    stories: storyCount,
    deployPoints,
    totalTokens,
    modelCostUsd,
    infraCostUsd,
    totalExpectedUsd,
    totalP90Usd,
    ...(budgetExceeded !== undefined && { budgetExceeded }),
  });
  const ledger = { ...ledgerBase, agentName };

  const markdown = renderFinopsMarkdown(finops, {
    planId: typeof plan.id === 'string' ? plan.id : undefined,
    epicsCount: plan.epics.length,
    budgetPerStoryUsd,
    moduleConfig,
  });

  return { finops, ledger, markdown };
}

/** Estimates a plan's cost and attaches `finops` to a copy of the plan. */
export function attachFinopsEstimate(plan: unknown, options: EstimateOptions = {}) {
  const { finops, ledger, markdown } = estimatePlanCost(plan, options);
  const updated = Object.freeze({ ...(plan as EstimatePlan), finops });
  return { plan: updated, finops, ledger, markdown };
}
