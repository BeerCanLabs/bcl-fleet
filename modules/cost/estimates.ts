// Finley cost estimates. Role models come from each agent's live factory configuration.
// Prices come from the factory model list. There is no hard-coded default model or price table.

import { assertNoSecrets } from '../../portal/src/secrets/detect.ts';
import { PASSES_PER_STORY } from '../../portal/src/fleet/expected-use.ts';
import { costModuleOn, type ProductLookup } from './charges.ts';
import { costOf, expectedTokens, validPrice } from './usage.ts';
import {
  FactorySourceError,
  type FactoryCatalogPrice,
  type FactoryEstimateSource,
  type RoleAgents,
} from './factory.ts';

export { TOKEN_BASELINE } from './usage.ts';
export { PASSES_PER_STORY };
export const P90_PASSES_PER_STORY = 3.0;
export const P90_BUFFER = 1.15;
export const INFRA_USD_PER_STORY = 0.14;
export const INFRA_USD_PER_DEPLOY_POINT = 0.20;
export const DEFAULT_JUROR_COUNT = 3;

const ROLE_LABELS: Record<string, string> = Object.freeze({
  chiefArchitect: 'Chief Architect',
  finops: 'FinOps',
  conductor: 'Conductor',
  coder: 'Coder',
  reviewer: 'PR Reviewer',
  qa: 'QA Engineer',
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
  /** Absent when the factory names no price for cached input; it is then priced as plain input. */
  cachedInputPerMTok?: number;
  priceSource: string;
}

export interface EstimateRoleRow {
  role: string;
  agentId: string;
  model: string;
  /** Runs this estimate counts. A juror's are its reviews and its votes. */
  runs: number;
  /** All input, the cached part included. */
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  sources: EstimateSourceNote;
}

export interface CostEstimate {
  estimateId: string;
  productId: string;
  /** The phase issue's number, when the estimate was asked for one phase. */
  phase?: number;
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
  /** The latest estimate made for that phase, else the product's latest. */
  latestFor(productId: string, phase: number): Promise<CostEstimate | null>;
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

  async latestFor(productId: string, phase: number): Promise<CostEstimate | null> {
    const own = [...this.byId.values()].filter((e) => e.productId === productId && e.phase === phase).at(-1);
    return own ? structuredClone(own) : this.latest(productId);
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

function catalogMap(entries: FactoryCatalogPrice[]): Map<string, FactoryCatalogPrice> {
  return new Map(entries.map((e) => [e.name, e]));
}

function priceFor(catalog: Map<string, FactoryCatalogPrice>, model: string, role: string): FactoryCatalogPrice {
  const entry = catalog.get(model);
  if (!entry || !validPrice(entry)) {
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
    : ledgerModel === undefined ? 'the factory ledger was not asked' : `factory ledger has no model sighting for ${agentId}`;
  return {
    role,
    agentId,
    model,
    modelSource: `live factory configuration for agent ${agentId}`,
    ledgerModel: ledgerModel ?? null,
    ledgerSource,
    ...priceNote(price),
  };
}

function priceNote(price: FactoryCatalogPrice): Pick<EstimateSourceNote, 'inputPerMTok' | 'outputPerMTok' | 'cachedInputPerMTok' | 'priceSource'> {
  const { inputPerMTok, outputPerMTok, cachedInputPerMTok } = price;
  return {
    inputPerMTok, outputPerMTok,
    ...(cachedInputPerMTok == null
      ? { priceSource: `factory model list for ${price.name}; it names no price for cached input, so cached input is priced as plain input` }
      : { cachedInputPerMTok, priceSource: `factory model list for ${price.name}` }),
  };
}

/**
 * Ask Finley for an estimate. Each role's model is that agent's live factory configuration.
 * Prices come from the factory model list. A model with no price fails and names the model.
 */
export async function askFinleyEstimate(
  input: { productId: string; stories: number; deployPoints?: number; jurorCount?: number; phase?: number },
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
  if (input.phase !== undefined && (!Number.isSafeInteger(input.phase) || input.phase < 1)) {
    throw new EstimateError('estimate_invalid', ['phase must be the number of the phase issue']);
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
    ['qa', roles.qa ?? ''],
  ];
  if (!roles.qa) throw new EstimateError('role_agents_required', ['qa agent id is required, so Tessa\'s runs are priced too']);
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
        ledgerModel: await deps.factory.latestLedgerModel(helperId) ?? null,
        ledgerSource: `juror grant for reviewer ${roles.reviewer}`,
        ...priceNote(price),
      });
    }
  }

  const plan = { stories: input.stories, passes: PASSES_PER_STORY, deployPoints };
  const p90Plan = { ...plan, passes: Math.max(PASSES_PER_STORY, P90_PASSES_PER_STORY) };

  let rawModelCost = 0;
  let rawP90ModelCost = 0;
  const roleRows: EstimateRoleRow[] = resolved.map((src) => {
    const expected = expectedTokens(src.role, plan);
    const cost = costOf(expected, src);
    rawModelCost += cost;
    rawP90ModelCost += costOf(expectedTokens(src.role, p90Plan), src);
    return {
      role: src.role,
      agentId: src.agentId,
      model: src.model,
      runs: expected.runs,
      input_tokens: expected.input,
      cached_input_tokens: expected.cachedInput,
      output_tokens: expected.output,
      cost_usd: roundN(cost, 4),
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
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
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
    '| Role | Agent | Model | Runs | Model source | Price source | Cost (USD) |',
    '|---|---|---|---:|---|---|---:|',
  ];
  for (const row of estimate.roles) {
    const label = ROLE_LABELS[row.role] ?? row.role;
    lines.push(
      `| ${label} | \`${row.agentId}\` | \`${row.model}\` | ${row.runs} | ${row.sources.modelSource}; ${row.sources.ledgerSource} | ${row.sources.priceSource} ($${row.sources.inputPerMTok}${row.sources.cachedInputPerMTok === undefined ? '' : ` / $${row.sources.cachedInputPerMTok} cached`} / $${row.sources.outputPerMTok} per MTok) | $${row.cost_usd.toFixed(4)} |`,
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
