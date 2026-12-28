// Charge a finished run to the product's cost center when the optional cost module is on.
// The module package itself (loader, product-field gating) is owned by a parallel slice; this file only
// records charges. Billing approval lives in billing.ts. Estimates live in estimates.ts.

import { assertNoSecrets } from '../../portal/src/secrets/detect.ts';

/** Product fields the cost module reads. Core stores them only when this module is listed. */
export interface CostProduct {
  productId: string;
  pm: string;
  techLead: string;
  costCenter?: string;
  costCenterOwner?: string;
  biller?: string;
}

/** Module name listed to turn cost charging on. Matches the optional cost package. */
export const COST_MODULE = 'cost';

export function costModuleOn(modules: readonly string[] | undefined): boolean {
  return (modules ?? []).includes(COST_MODULE);
}

export interface FinishedRun {
  runId: string;
  productId: string;
  costUsd: number;
}

export interface CostCharge {
  costCenter: string;
  productId: string;
  /** Opaque biller the charge is attributed to. Defaults to the product id. */
  biller: string;
  runId: string;
  costUsd: number;
  chargedAt: string;
}

export class ChargeError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function validateFinishedRun(input: Partial<FinishedRun>): string[] {
  const e: string[] = [];
  if (!input.runId || !RUN_ID_RE.test(input.runId)) e.push('runId is required');
  if (!input.productId || typeof input.productId !== 'string') e.push('productId is required');
  if (typeof input.costUsd !== 'number' || !Number.isFinite(input.costUsd) || input.costUsd < 0)
    e.push('costUsd must be a non-negative finite number');
  return e;
}

/** Product biller when the record has one; otherwise the product id (factory billers are opaque ids). */
export function billerFor(product: CostProduct): string {
  const biller = product.biller?.trim();
  return biller && biller.length > 0 ? biller : product.productId;
}

export interface ChargeLedger {
  /** Records a charge. The same runId is stored once (harness delivery is at-least-once). */
  record(charge: CostCharge): Promise<CostCharge>;
  listByCostCenter(costCenter: string): Promise<CostCharge[]>;
  getByRunId(runId: string): Promise<CostCharge | null>;
}

export class InMemoryChargeLedger implements ChargeLedger {
  private byRun = new Map<string, CostCharge>();
  private byCenter = new Map<string, CostCharge[]>();

  async record(charge: CostCharge): Promise<CostCharge> {
    assertNoSecrets(charge);
    const existing = this.byRun.get(charge.runId);
    if (existing) return structuredClone(existing);
    const stored = structuredClone(charge);
    this.byRun.set(stored.runId, stored);
    const key = stored.costCenter;
    const list = this.byCenter.get(key) ?? [];
    list.push(stored);
    this.byCenter.set(key, list);
    return structuredClone(stored);
  }

  async listByCostCenter(costCenter: string): Promise<CostCharge[]> {
    return structuredClone(this.byCenter.get(costCenter) ?? []);
  }

  async getByRunId(runId: string): Promise<CostCharge | null> {
    const found = this.byRun.get(runId);
    return found ? structuredClone(found) : null;
  }
}

export interface ProductLookup {
  get(productId: string): Promise<CostProduct | null>;
}

export interface FinishRunResult {
  run: FinishedRun;
  charged: boolean;
  charge: CostCharge | null;
}

/**
 * Finish a run. With the cost module on and a product cost center, the run's cost is charged to that
 * cost center. With the module off, the run finishes and nothing is charged.
 */
export async function finishRun(
  input: FinishedRun,
  deps: { registry: ProductLookup; ledger: ChargeLedger; modules?: readonly string[]; now?: () => string },
): Promise<FinishRunResult> {
  assertNoSecrets(input);
  const errors = validateFinishedRun(input);
  if (errors.length) throw new ChargeError('run_invalid', errors);

  const product = await deps.registry.get(input.productId);
  if (!product) throw new ChargeError('product_not_found', [`product ${input.productId} not found`]);

  const run: FinishedRun = { runId: input.runId, productId: input.productId, costUsd: input.costUsd };

  if (!costModuleOn(deps.modules)) return { run, charged: false, charge: null };

  const costCenter = product.costCenter?.trim();
  if (!costCenter) throw new ChargeError('cost_center_required', [`product ${product.productId} has no cost center`]);

  const existing = await deps.ledger.getByRunId(run.runId);
  // The portal records what a run cost before it is charged; that row has no cost center yet.
  if (existing?.costCenter) return { run, charged: true, charge: existing };

  const charge = await deps.ledger.record({
    costCenter,
    productId: product.productId,
    biller: billerFor(product),
    runId: run.runId,
    costUsd: run.costUsd,
    chargedAt: (deps.now ?? (() => new Date().toISOString()))(),
  });
  return { run, charged: true, charge };
}
