// FinOps cost-estimation engine. Lives in the cost module; core does not import this file.
// Computes model, token, and infrastructure cost estimates and renders the Markdown cost table.

import { assertDisplayName, finopsName, ledgerEntry } from './names.ts';

export const DEFAULT_MODEL_RATES = Object.freeze({
  'claude-sonnet-5-5': Object.freeze({ inputPerMTok: 2.00, outputPerMTok: 10.00 }),
  'gemini-4-argon': Object.freeze({ inputPerMTok: 2.00, outputPerMTok: 10.00 }),
  'grok-4.7': Object.freeze({ inputPerMTok: 2.00, outputPerMTok: 6.00 }),
  'claude-haiku-5-5': Object.freeze({ inputPerMTok: 0.10, outputPerMTok: 0.50 }),
});

export const DEFAULT_ROLE_MODELS = Object.freeze({
  chiefArchitect: 'claude-sonnet-5-5',
  finops: 'claude-haiku-5-5',
  conductor: 'claude-haiku-5-5',
  coder: 'claude-sonnet-5-5',
  reviewer: 'claude-sonnet-5-5',
  'juror-1': 'claude-sonnet-5-5',
  'juror-2': 'gemini-4-argon',
  'juror-3': 'grok-4.7',
  opsLeader: 'claude-sonnet-5-5',
});

export const DEFAULT_TOKEN_BASELINE = Object.freeze({
  chiefArchitect: Object.freeze({ input: 1_200_000, output: 110_000 }),
  finops: Object.freeze({ input: 15_000, output: 1_500 }),
  conductor: Object.freeze({ input: 12_000, output: 1_200 }),
  coder: Object.freeze({ input: 380_000, output: 16_000 }),
  reviewer: Object.freeze({ input: 190_000, output: 6_000 }),
  juror: Object.freeze({ input: 95_000, output: 2_500 }),
  opsLeader: Object.freeze({ input: 950_000, output: 60_000 }),
});

export const DEFAULT_PASSES_PER_STORY = 2.5;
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
  modelRates?: Record<string, { inputPerMTok: number; outputPerMTok: number }>;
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
const roundInt = (val: number) => Math.floor(val + 0.5 + 1e-9);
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
  rates: Record<string, { inputPerMTok: number; outputPerMTok: number }>,
  model: string,
  role: string,
) {
  const rate = rates[model];
  if (!isPlainObject(rate)
    || typeof rate.inputPerMTok !== 'number' || !Number.isFinite(rate.inputPerMTok) || rate.inputPerMTok < 0
    || typeof rate.outputPerMTok !== 'number' || !Number.isFinite(rate.outputPerMTok) || rate.outputPerMTok < 0) {
    throw new Error(`unknown or invalid model rate for ${role} model "${String(model)}"`);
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
  baseline,
}: {
  stories: number;
  passesPerStory: number;
  deployPoints: number;
  roleModels: Record<string, string>;
  rates: Record<string, { inputPerMTok: number; outputPerMTok: number }>;
  baseline: typeof DEFAULT_TOKEN_BASELINE;
}) {
  const storyPasses = stories * passesPerStory;
  const juryPasses = stories * Math.max(0, passesPerStory - 1);
  const specs: Array<[string, number, number]> = [
    ['chiefArchitect', baseline.chiefArchitect.input, baseline.chiefArchitect.output],
    ['finops', baseline.finops.input, baseline.finops.output],
    ['conductor', storyPasses * baseline.conductor.input, storyPasses * baseline.conductor.output],
    ['coder', storyPasses * baseline.coder.input, storyPasses * baseline.coder.output],
    ['reviewer', storyPasses * baseline.reviewer.input, storyPasses * baseline.reviewer.output],
  ];
  if (juryPasses > 0) {
    for (const j of ['juror-1', 'juror-2', 'juror-3'] as const) {
      specs.push([j, juryPasses * baseline.juror.input, juryPasses * baseline.juror.output]);
    }
  }
  if (deployPoints > 0) {
    specs.push(['opsLeader', deployPoints * baseline.opsLeader.input, deployPoints * baseline.opsLeader.output]);
  }
  let rawModelCost = 0;
  const models = specs.map(([role, rawIn, rawOut]) => {
    const model = roleModels[role];
    if (typeof model !== 'string' || model.length === 0) {
      throw new Error(`missing model assignment for role "${role}"`);
    }
    const rate = resolveRate(rates, model, role);
    const input_tokens = roundInt(rawIn);
    const output_tokens = roundInt(rawOut);
    const rawCost = (input_tokens * rate.inputPerMTok + output_tokens * rate.outputPerMTok) / 1_000_000;
    rawModelCost += rawCost;
    return {
      role,
      model,
      input_tokens,
      output_tokens,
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
      '| Role | Model | Input Tokens | Output Tokens | Cost (USD) |',
      '|---|---|---:|---:|---:|',
    );
    for (const m of b.models as Array<Record<string, unknown>>) {
      const role = String(m.role);
      const label = ROLE_LABELS[role] ?? role;
      lines.push(`| ${escMd(label)} | \`${escCode(m.model)}\` | ${fmtInt(Number(m.input_tokens))} | ${fmtInt(Number(m.output_tokens))} | $${Number(m.cost_usd).toFixed(4)} |`);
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

  if (options.roleModels !== undefined && !isPlainObject(options.roleModels)) {
    throw new TypeError('options.roleModels must be an object');
  }
  if (options.modelRates !== undefined && !isPlainObject(options.modelRates)) {
    throw new TypeError('options.modelRates must be an object');
  }

  const roleModels = { ...DEFAULT_ROLE_MODELS, ...(options.roleModels ?? {}) };
  const rates = { ...DEFAULT_MODEL_RATES, ...(options.modelRates ?? {}) };
  const deployPoints = plan.epics.filter((e) => e.deploy_point === true).length;

  const { models, rawModelCost } = computeModelRows({
    stories: storyCount,
    passesPerStory,
    deployPoints,
    roleModels,
    rates,
    baseline: DEFAULT_TOKEN_BASELINE,
  });
  const { rawModelCost: rawP90ModelCost } = computeModelRows({
    stories: storyCount,
    passesPerStory: p90PassesPerStory,
    deployPoints,
    roleModels,
    rates,
    baseline: DEFAULT_TOKEN_BASELINE,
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
