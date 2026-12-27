// Finley cost estimates. Role models come from each agent's live factory configuration.
// Prices come from the factory model list. There is no hard-coded default model or price table.

import { assertNoSecrets } from '../../portal/src/secrets/detect.ts';
import { costModuleOn, type ProductLookup } from './charges.ts';
import {
  FactorySourceError,
  type FactoryCatalogPrice,
  type FactoryEstimateSource,
  type RoleAgents,
} from './factory.ts';

/** Measured per-pass token baseline. These are usage counts, not model or price defaults. */
export const TOKEN_BASELINE = Object.freeze({
  chiefArchitect: Object.freeze({ input: 1_200_000, output: 110_000 }),
  finops: Object.freeze({ input: 15_000, output: 1_500 }),
  conductor: Object.freeze({ input: 12_000, output: 1_200 }),
  coder: Object.freeze({ input: 380_000, output: 16_000 }),
  reviewer: Object.freeze({ input: 190_000, output: 6_000 }),
  juror: Object.freeze({ input: 95_000, output: 2_500 }),
  opsLeader: Object.freeze({ input: 950_000, output: 60_000 }),
});

export const PASSES_PER_STORY = 2.5;
export const P90_PASSES_PER_STORY = 3.0;
export const P90_BUFFER = 1.15;
export const INFRA_USD_PER_STORY = 0.14;
export const INFRA_USD_PER_DEPLOY_POINT = 0.20;
export const DEFAULT_JUROR_COUNT = 3;
/** A review round runs the jury twice: reviewers, then as many new voters on the merged findings (docs/rev-flip.md). */
export const JURY_PASSES_PER_ROUND = 2;

const ROLE_LABELS: Record<string, string> = Object.freeze({
  chiefArchitect: 'Chief Architect',
  finops: 'FinOps',
  conductor: 'Conductor',
  coder: 'Coder',
  reviewer: 'PR Reviewer',
  opsLeader: 'Ops Leader',
});

export interface EstimateSourceNote {
  role: string;
  agentId: string;
  model: string;
  modelSource: string;
  ledgerModel: string | null;
  ledgerSource: string;
  inputPerMTok: number;
  outputPerMTok: number;
  priceSource: string;
}

export interface EstimateRoleRow {
  role: string;
  agentId: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  sources: EstimateSourceNote;
}

export interface CostEstimate {
  estimateId: string;
  productId: string;
  stories: number;
  deployPoints: number;
  jurorCount: number;
  roles: EstimateRoleRow[];
  sources: EstimateSourceNote[];
  modelCostUsd: number;
  infraCostUsd: number;
  totalExpectedUsd: number;
  totalP90Usd: number;
  summary: string;
  createdAt: string;
}

export class EstimateError extends Error {
  readonly code: string;
  readonly errors: string[];
  readonly model?: string;
  constructor(code: string, errors: string[], model?: string) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
    this.model = model;
  }
}

export interface EstimateStore {
  put(estimate: CostEstimate): Promise<CostEstimate>;
  latest(productId: string): Promise<CostEstimate | null>;
  get(estimateId: string): Promise<CostEstimate | null>;
}

export class InMemoryEstimateStore implements EstimateStore {
  private byId = new Map<string, CostEstimate>();
  private latestByProduct = new Map<string, string>();

  async put(estimate: CostEstimate): Promise<CostEstimate> {
    assertNoSecrets(estimate);
    const stored = structuredClone(estimate);
    this.byId.set(stored.estimateId, stored);
    this.latestByProduct.set(stored.productId, stored.estimateId);
    return structuredClone(stored);
  }

  async latest(productId: string): Promise<CostEstimate | null> {
    const id = this.latestByProduct.get(productId);
    if (!id) return null;
    const found = this.byId.get(id);
    return found ? structuredClone(found) : null;
  }

  async get(estimateId: string): Promise<CostEstimate | null> {
    const found = this.byId.get(estimateId);
    return found ? structuredClone(found) : null;
  }
}

export interface EstimateDeps {
  registry: ProductLookup;
  factory?: FactoryEstimateSource;
  roleAgents?: RoleAgents;
  store: EstimateStore;
  modules?: readonly string[];
  now?: () => string;
  nextId?: () => string;
}

const roundN = (val: number, digits: number) =>
  Number((Math.floor(val * (10 ** digits) + 0.5 + 1e-9) / (10 ** digits)).toFixed(digits));
const roundInt = (val: number) => Math.floor(val + 0.5 + 1e-9);

function catalogMap(entries: FactoryCatalogPrice[]): Map<string, FactoryCatalogPrice> {
  return new Map(entries.map((e) => [e.name, e]));
}

function priceFor(catalog: Map<string, FactoryCatalogPrice>, model: string, role: string): FactoryCatalogPrice {
  const entry = catalog.get(model);
  if (
    !entry
    || typeof entry.inputPerMTok !== 'number' || !Number.isFinite(entry.inputPerMTok) || entry.inputPerMTok < 0
    || typeof entry.outputPerMTok !== 'number' || !Number.isFinite(entry.outputPerMTok) || entry.outputPerMTok < 0
  ) {
    throw new EstimateError(
      'model_unpriced',
      [`model ${model} has no price in the factory model list (role ${role})`],
      model,
    );
  }
  return entry;
}

async function resolveRoleModel(
  factory: FactoryEstimateSource,
  catalog: Map<string, FactoryCatalogPrice>,
  role: string,
  agentId: string,
): Promise<EstimateSourceNote> {
  let config;
  try {
    config = await factory.getAgentConfig(agentId);
  } catch (err) {
    if (err instanceof FactorySourceError) throw new EstimateError(err.code, err.errors);
    throw err;
  }
  const model = config.currentModel?.trim();
  if (!model) {
    throw new EstimateError('model_missing', [`agent ${agentId} has no current model for role ${role}`]);
  }
  const ledgerModel = await factory.latestLedgerModel(agentId);
  const price = priceFor(catalog, model, role);
  const ledgerSource = ledgerModel
    ? (ledgerModel === model
      ? `factory ledger confirms ${agentId} last ran ${ledgerModel}`
      : `factory ledger last billed ${agentId} on ${ledgerModel}; estimate uses live factory configuration ${model}`)
    : `factory ledger has no model sighting for ${agentId}`;
  return {
    role,
    agentId,
    model,
    modelSource: `live factory configuration for agent ${agentId}`,
    ledgerModel,
    ledgerSource,
    inputPerMTok: price.inputPerMTok,
    outputPerMTok: price.outputPerMTok,
    priceSource: `factory model list for ${model}`,
  };
}

function rowCost(tokensIn: number, tokensOut: number, price: FactoryCatalogPrice): number {
  return (tokensIn * price.inputPerMTok + tokensOut * price.outputPerMTok) / 1_000_000;
}

/**
 * Ask Finley for an estimate. Each role's model is that agent's live factory configuration.
 * Prices come from the factory model list. A model with no price fails and names the model.
 */
export async function askFinleyEstimate(
  input: { productId: string; stories: number; deployPoints?: number; jurorCount?: number },
  deps: EstimateDeps,
): Promise<CostEstimate> {
  assertNoSecrets(input);
  if (!costModuleOn(deps.modules)) {
    throw new EstimateError('cost_module_off', ['estimates run only when the cost module is listed']);
  }
  if (!input.productId) throw new EstimateError('estimate_invalid', ['productId is required']);
  if (!Number.isInteger(input.stories) || input.stories < 1) {
    throw new EstimateError('estimate_invalid', ['stories must be a positive integer']);
  }
  const deployPoints = input.deployPoints ?? 0;
  if (!Number.isInteger(deployPoints) || deployPoints < 0) {
    throw new EstimateError('estimate_invalid', ['deployPoints must be a non-negative integer']);
  }
  const jurorCount = input.jurorCount ?? DEFAULT_JUROR_COUNT;
  if (!Number.isInteger(jurorCount) || jurorCount < 0 || jurorCount > 5) {
    throw new EstimateError('estimate_invalid', ['jurorCount must be an integer from 0 to 5']);
  }

  const product = await deps.registry.get(input.productId);
  if (!product) throw new EstimateError('product_not_found', [`product ${input.productId} not found`]);

  if (!deps.factory) {
    throw new EstimateError('factory_unavailable', ['live factory configuration and model list are required']);
  }
  if (!deps.roleAgents) {
    throw new EstimateError('role_agents_required', ['role-to-agent mapping is required to read live factory configuration']);
  }

  const catalog = catalogMap(await deps.factory.listCatalog());
  const roles = deps.roleAgents;
  const resolved: EstimateSourceNote[] = [];

  const named: Array<[string, string]> = [
    ['chiefArchitect', roles.chiefArchitect],
    ['finops', roles.finops],
    ['conductor', roles.conductor],
    ['coder', roles.coder],
    ['reviewer', roles.reviewer],
  ];
  if (deployPoints > 0) {
    if (!roles.opsLeader) {
      throw new EstimateError('role_agents_required', ['opsLeader agent id is required when deployPoints > 0']);
    }
    named.push(['opsLeader', roles.opsLeader]);
  }

  for (const [role, agentId] of named) {
    resolved.push(await resolveRoleModel(deps.factory, catalog, role, agentId));
  }

  if (jurorCount > 0) {
    const grant = await deps.factory.jurorGrantModels(roles.reviewer);
    if (!grant.length) {
      throw new EstimateError('juror_models_missing', [
        `Rev agent ${roles.reviewer} has no juror models to price`,
      ]);
    }
    for (let i = 0; i < jurorCount; i++) {
      const model = grant[i % grant.length]!;
      const price = priceFor(catalog, model, `juror-${i + 1}`);
      const helperId = `${roles.reviewer}:juror-grant`;
      resolved.push({
        role: `juror-${i + 1}`,
        agentId: helperId,
        model,
        modelSource: `juror models Rev picks from (agent ${roles.reviewer})`,
        ledgerModel: await deps.factory.latestLedgerModel(helperId),
        ledgerSource: `juror grant for reviewer ${roles.reviewer}`,
        inputPerMTok: price.inputPerMTok,
        outputPerMTok: price.outputPerMTok,
        priceSource: `factory model list for ${model}`,
      });
    }
  }

  const storyPasses = input.stories * PASSES_PER_STORY;
  const juryPasses = input.stories * Math.max(0, PASSES_PER_STORY - 1) * JURY_PASSES_PER_ROUND;
  const p90StoryPasses = input.stories * Math.max(PASSES_PER_STORY, P90_PASSES_PER_STORY);
  const p90JuryPasses = input.stories * Math.max(0, Math.max(PASSES_PER_STORY, P90_PASSES_PER_STORY) - 1) * JURY_PASSES_PER_ROUND;

  const tokensFor = (role: string, expected: boolean): { input: number; output: number } => {
    const passes = expected ? storyPasses : p90StoryPasses;
    const jury = expected ? juryPasses : p90JuryPasses;
    if (role === 'chiefArchitect') return TOKEN_BASELINE.chiefArchitect;
    if (role === 'finops') return TOKEN_BASELINE.finops;
    if (role === 'conductor') return { input: passes * TOKEN_BASELINE.conductor.input, output: passes * TOKEN_BASELINE.conductor.output };
    if (role === 'coder') return { input: passes * TOKEN_BASELINE.coder.input, output: passes * TOKEN_BASELINE.coder.output };
    if (role === 'reviewer') return { input: passes * TOKEN_BASELINE.reviewer.input, output: passes * TOKEN_BASELINE.reviewer.output };
    if (role.startsWith('juror-')) return { input: jury * TOKEN_BASELINE.juror.input, output: jury * TOKEN_BASELINE.juror.output };
    if (role === 'opsLeader') return { input: deployPoints * TOKEN_BASELINE.opsLeader.input, output: deployPoints * TOKEN_BASELINE.opsLeader.output };
    throw new EstimateError('estimate_invalid', [`unknown role ${role}`]);
  };

  let rawModelCost = 0;
  let rawP90ModelCost = 0;
  const roleRows: EstimateRoleRow[] = resolved.map((src) => {
    const price = { name: src.model, inputPerMTok: src.inputPerMTok, outputPerMTok: src.outputPerMTok, subscription: false };
    const expected = tokensFor(src.role, true);
    const p90 = tokensFor(src.role, false);
    const input_tokens = roundInt(expected.input);
    const output_tokens = roundInt(expected.output);
    rawModelCost += rowCost(input_tokens, output_tokens, price);
    rawP90ModelCost += rowCost(roundInt(p90.input), roundInt(p90.output), price);
    return {
      role: src.role,
      agentId: src.agentId,
      model: src.model,
      input_tokens,
      output_tokens,
      cost_usd: roundN(rowCost(input_tokens, output_tokens, price), 4),
      sources: src,
    };
  });

  const infraCostUsd = roundN(input.stories * INFRA_USD_PER_STORY + deployPoints * INFRA_USD_PER_DEPLOY_POINT, 2);
  const modelCostUsd = roundN(rawModelCost, 2);
  const totalExpectedUsd = roundN(rawModelCost + infraCostUsd, 2);
  const totalP90Usd = roundN(rawP90ModelCost * P90_BUFFER + infraCostUsd, 2);
  const storyNoun = input.stories === 1 ? 'story' : 'stories';
  const summary = `${input.stories} ${storyNoun}: $${totalExpectedUsd.toFixed(2)} expected, $${totalP90Usd.toFixed(2)} P90`;

  const estimate: CostEstimate = {
    estimateId: (deps.nextId ?? (() => `est-${Date.now()}`))(),
    productId: product.productId,
    stories: input.stories,
    deployPoints,
    jurorCount,
    roles: roleRows,
    sources: resolved,
    modelCostUsd,
    infraCostUsd,
    totalExpectedUsd,
    totalP90Usd,
    summary,
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  };
  return deps.store.put(estimate);
}

export function renderEstimateMarkdown(estimate: CostEstimate): string {
  const lines = [
    '### FinOps Cost Estimate',
    '',
    `**Summary:** ${estimate.summary}`,
    '',
    '| Role | Agent | Model | Model source | Price source | Cost (USD) |',
    '|---|---|---|---|---|---:|',
  ];
  for (const row of estimate.roles) {
    const label = ROLE_LABELS[row.role] ?? row.role;
    lines.push(
      `| ${label} | \`${row.agentId}\` | \`${row.model}\` | ${row.sources.modelSource}; ${row.sources.ledgerSource} | ${row.sources.priceSource} ($${row.sources.inputPerMTok} / $${row.sources.outputPerMTok} per MTok) | $${row.cost_usd.toFixed(4)} |`,
    );
  }
  lines.push(
    '',
    `- **Model Cost (Expected):** $${estimate.modelCostUsd.toFixed(2)}`,
    `- **Infrastructure Cost:** $${estimate.infraCostUsd.toFixed(2)}`,
    `- **Total Expected Budget:** **$${estimate.totalExpectedUsd.toFixed(2)}**`,
    `- **P90 Ceiling:** **$${estimate.totalP90Usd.toFixed(2)}**`,
  );
  return `${lines.join('\n')}\n`;
}
