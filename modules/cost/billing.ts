// Billing approval, product activation, work start, and team cost approval for the optional cost module.
// Charges land on the product's cost center (see charges.ts). Billing approval is for that same cost center:
// a product activates and starts work only when billing on that center is approved.
// Finley estimates feed the cost approval the team signs off (see estimates.ts).

import { assertNoSecrets } from '../../portal/src/secrets/detect.ts';
import { billerFor, costModuleOn, type CostCharge, type CostProduct, type ProductLookup } from './charges.ts';

export type BillingStatus = 'pending' | 'approved' | 'withdrawn';
export type CostApprovalStatus = 'pending' | 'approved';

export interface BillingRecord {
  productId: string;
  costCenter: string;
  biller: string;
  status: BillingStatus;
  requestedBy: string;
  approvedBy: string | null;
  autoApproved: boolean;
  updatedAt: string;
}

export interface CostApproval {
  runId: string;
  productId: string;
  costCenter: string;
  costUsd: number;
  status: CostApprovalStatus;
  approvedBy: string | null;
  updatedAt: string;
  /** Latest Finley estimate the team saw when this cost was recorded or approved. */
  estimateId: string | null;
  estimateUsd: number | null;
}

export interface ProductWorkState {
  productId: string;
  active: boolean;
  activatedAt: string | null;
  lastRefusal: WorkRefusal | null;
}

export interface WorkRefusal {
  productId: string;
  code: string;
  reason: string;
  costCenter: string | null;
  at: string;
}

export interface StartedWork {
  runId: string;
  productId: string;
  startedAt: string;
}

export class BillingError extends Error {
  readonly code: string;
  readonly errors: string[];
  readonly report?: WorkRefusal;
  constructor(code: string, errors: string[], report?: WorkRefusal) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
    this.report = report;
  }
}

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;

export interface BillingStore {
  getBilling(productId: string): Promise<BillingRecord | null>;
  putBilling(record: BillingRecord): Promise<BillingRecord>;
  getWork(productId: string): Promise<ProductWorkState>;
  putWork(state: ProductWorkState): Promise<ProductWorkState>;
  getRun(runId: string): Promise<StartedWork | null>;
  putRun(run: StartedWork): Promise<StartedWork>;
  getCostApproval(runId: string): Promise<CostApproval | null>;
  putCostApproval(approval: CostApproval): Promise<CostApproval>;
  listCostApprovals(productId: string): Promise<CostApproval[]>;
}

export class InMemoryBillingStore implements BillingStore {
  private billing = new Map<string, BillingRecord>();
  private work = new Map<string, ProductWorkState>();
  private runs = new Map<string, StartedWork>();
  private costs = new Map<string, CostApproval>();

  async getBilling(productId: string): Promise<BillingRecord | null> {
    const found = this.billing.get(productId);
    return found ? structuredClone(found) : null;
  }

  async putBilling(record: BillingRecord): Promise<BillingRecord> {
    assertNoSecrets(record);
    const stored = structuredClone(record);
    this.billing.set(stored.productId, stored);
    return structuredClone(stored);
  }

  async getWork(productId: string): Promise<ProductWorkState> {
    const found = this.work.get(productId);
    return found
      ? structuredClone(found)
      : { productId, active: false, activatedAt: null, lastRefusal: null };
  }

  async putWork(state: ProductWorkState): Promise<ProductWorkState> {
    assertNoSecrets(state);
    const stored = structuredClone(state);
    this.work.set(stored.productId, stored);
    return structuredClone(stored);
  }

  async getRun(runId: string): Promise<StartedWork | null> {
    const found = this.runs.get(runId);
    return found ? structuredClone(found) : null;
  }

  async putRun(run: StartedWork): Promise<StartedWork> {
    assertNoSecrets(run);
    const stored = structuredClone(run);
    this.runs.set(stored.runId, stored);
    return structuredClone(stored);
  }

  async getCostApproval(runId: string): Promise<CostApproval | null> {
    const found = this.costs.get(runId);
    return found ? structuredClone(found) : null;
  }

  async putCostApproval(approval: CostApproval): Promise<CostApproval> {
    assertNoSecrets(approval);
    const stored = structuredClone(approval);
    this.costs.set(stored.runId, stored);
    return structuredClone(stored);
  }

  async listCostApprovals(productId: string): Promise<CostApproval[]> {
    return structuredClone([...this.costs.values()].filter((c) => c.productId === productId));
  }
}

export interface BillingDeps {
  registry: ProductLookup;
  store: BillingStore;
  modules?: readonly string[];
  now?: () => string;
  /** Latest Finley estimate for the product; feeds the cost the team signs off. */
  estimate?: { estimateId: string; totalExpectedUsd: number } | null;
}

function nowOf(deps: BillingDeps): string {
  return (deps.now ?? (() => new Date().toISOString()))();
}

function requireHandle(value: unknown, field: string): string {
  if (typeof value !== 'string' || !HANDLE_RE.test(value)) {
    throw new BillingError('billing_invalid', [`${field} is required`]);
  }
  return value;
}

function teamMembers(product: CostProduct): string[] {
  const owner = product.costCenterOwner?.trim();
  return [product.pm, product.techLead, owner].filter((h): h is string => !!h && h.length > 0);
}

function assertTeamApprover(product: CostProduct, actor: string): void {
  if (!teamMembers(product).includes(actor)) {
    throw new BillingError('billing_forbidden', [
      `only the product team or cost-center owner may approve costs for ${product.productId}`,
    ]);
  }
}

function productCostCenter(product: CostProduct): string {
  const costCenter = product.costCenter?.trim();
  if (!costCenter) {
    throw new BillingError('cost_center_required', [`product ${product.productId} has no cost center`]);
  }
  return costCenter;
}

async function loadProduct(deps: BillingDeps, productId: string): Promise<CostProduct> {
  const product = await deps.registry.get(productId);
  if (!product) throw new BillingError('product_not_found', [`product ${productId} not found`]);
  return product;
}

/**
 * Record a billing request for the product's cost center. When the product owner is also the
 * cost-center owner, approval is recorded automatically. Billing is always against the same
 * cost center that later receives the product's charges.
 */
export async function requestBilling(
  input: { productId: string; requestedBy: string },
  deps: BillingDeps,
): Promise<BillingRecord | null> {
  assertNoSecrets(input);
  if (!costModuleOn(deps.modules)) return null;
  const product = await loadProduct(deps, input.productId);
  const costCenter = product.costCenter?.trim();
  if (!costCenter) return null;
  const requestedBy = requireHandle(input.requestedBy, 'requestedBy');
  const owner = product.costCenterOwner?.trim();
  const autoApproved = !!owner && owner === product.pm && requestedBy === product.pm;
  const record: BillingRecord = {
    productId: product.productId,
    costCenter,
    biller: billerFor(product),
    status: autoApproved ? 'approved' : 'pending',
    requestedBy,
    approvedBy: autoApproved ? product.pm : null,
    autoApproved,
    updatedAt: nowOf(deps),
  };
  return deps.store.putBilling(record);
}

/** Team approves billing so the product may charge its cost center. */
export async function approveBilling(
  input: { productId: string; approvedBy: string },
  deps: BillingDeps,
): Promise<BillingRecord> {
  assertNoSecrets(input);
  if (!costModuleOn(deps.modules)) {
    throw new BillingError('cost_module_off', ['billing approval runs only when the cost module is listed']);
  }
  const product = await loadProduct(deps, input.productId);
  const costCenter = productCostCenter(product);
  const approvedBy = requireHandle(input.approvedBy, 'approvedBy');
  assertTeamApprover(product, approvedBy);
  const existing = await deps.store.getBilling(product.productId);
  const record: BillingRecord = {
    productId: product.productId,
    costCenter,
    biller: billerFor(product),
    status: 'approved',
    requestedBy: existing?.requestedBy ?? approvedBy,
    approvedBy,
    autoApproved: false,
    updatedAt: nowOf(deps),
  };
  return deps.store.putBilling(record);
}

/** Withdraw billing. Later activation and start checks refuse until billing is approved again. */
export async function withdrawBilling(
  input: { productId: string; withdrawnBy: string },
  deps: BillingDeps,
): Promise<BillingRecord> {
  assertNoSecrets(input);
  if (!costModuleOn(deps.modules)) {
    throw new BillingError('cost_module_off', ['billing approval runs only when the cost module is listed']);
  }
  const product = await loadProduct(deps, input.productId);
  const costCenter = productCostCenter(product);
  const withdrawnBy = requireHandle(input.withdrawnBy, 'withdrawnBy');
  assertTeamApprover(product, withdrawnBy);
  const existing = await deps.store.getBilling(product.productId);
  const record: BillingRecord = {
    productId: product.productId,
    costCenter,
    biller: billerFor(product),
    status: 'withdrawn',
    requestedBy: existing?.requestedBy ?? withdrawnBy,
    approvedBy: existing?.approvedBy ?? null,
    autoApproved: false,
    updatedAt: nowOf(deps),
  };
  return deps.store.putBilling(record);
}

export async function billingForProduct(productId: string, deps: BillingDeps): Promise<BillingRecord | null> {
  return deps.store.getBilling(productId);
}

async function approvedBillingOnCostCenter(
  product: CostProduct,
  deps: BillingDeps,
): Promise<{ ok: true; billing: BillingRecord } | { ok: false; code: string; reason: string }> {
  const costCenter = product.costCenter?.trim() ?? null;
  if (!costCenter) {
    return { ok: false, code: 'cost_center_required', reason: `product ${product.productId} has no cost center` };
  }
  const billing = await deps.store.getBilling(product.productId);
  if (!billing || billing.status === 'pending') {
    return {
      ok: false,
      code: 'billing_not_approved',
      reason: `product ${product.productId} has no approved billing on cost center ${costCenter}`,
    };
  }
  if (billing.status === 'withdrawn') {
    return {
      ok: false,
      code: 'billing_withdrawn',
      reason: `billing for product ${product.productId} on cost center ${costCenter} was withdrawn`,
    };
  }
  if (billing.costCenter !== costCenter) {
    return {
      ok: false,
      code: 'billing_not_approved',
      reason: `approved billing for ${product.productId} is not on cost center ${costCenter}`,
    };
  }
  return { ok: true, billing };
}

async function refuseWork(
  product: CostProduct,
  code: string,
  reason: string,
  deps: BillingDeps,
): Promise<never> {
  const report: WorkRefusal = {
    productId: product.productId,
    code,
    reason,
    costCenter: product.costCenter?.trim() ?? null,
    at: nowOf(deps),
  };
  const state = await deps.store.getWork(product.productId);
  await deps.store.putWork({ ...state, lastRefusal: report });
  throw new BillingError(code, [reason], report);
}

/** Activate a product. With the cost module on, activation requires approved billing on its cost center. */
export async function activateProduct(
  input: { productId: string },
  deps: BillingDeps,
): Promise<{ product: CostProduct; work: ProductWorkState; billing: BillingRecord | null }> {
  assertNoSecrets(input);
  const product = await loadProduct(deps, input.productId);
  if (costModuleOn(deps.modules)) {
    const check = await approvedBillingOnCostCenter(product, deps);
    if (!check.ok) await refuseWork(product, check.code, check.reason, deps);
  }
  const work = await deps.store.putWork({
    productId: product.productId,
    active: true,
    activatedAt: nowOf(deps),
    lastRefusal: null,
  });
  return { product, work, billing: await deps.store.getBilling(product.productId) };
}

/**
 * Start work for a product. With the cost module on, the product must be active and billing on its
 * cost center must still be approved. A withdrawn billing is refused and reported on the product.
 */
export async function startWork(
  input: { runId: string; productId: string },
  deps: BillingDeps,
): Promise<{ run: StartedWork; work: ProductWorkState; billing: BillingRecord | null }> {
  assertNoSecrets(input);
  if (!input.runId || !RUN_ID_RE.test(input.runId)) throw new BillingError('run_invalid', ['runId is required']);
  if (!input.productId) throw new BillingError('run_invalid', ['productId is required']);
  const product = await loadProduct(deps, input.productId);
  const existing = await deps.store.getRun(input.runId);
  if (existing) {
    if (existing.productId !== product.productId) {
      throw new BillingError('run_invalid', [`run ${input.runId} already belongs to ${existing.productId}`]);
    }
    return {
      run: existing,
      work: await deps.store.getWork(product.productId),
      billing: await deps.store.getBilling(product.productId),
    };
  }

  if (costModuleOn(deps.modules)) {
    const work = await deps.store.getWork(product.productId);
    if (!work.active) {
      await refuseWork(
        product,
        'product_not_active',
        `product ${product.productId} is not active`,
        deps,
      );
    }
    const check = await approvedBillingOnCostCenter(product, deps);
    if (!check.ok) await refuseWork(product, check.code, check.reason, deps);
  }

  const run = await deps.store.putRun({
    runId: input.runId,
    productId: product.productId,
    startedAt: nowOf(deps),
  });
  const work = await deps.store.putWork({
    ...(await deps.store.getWork(product.productId)),
    lastRefusal: null,
  });
  return { run, work, billing: await deps.store.getBilling(product.productId) };
}

/** After a charge lands on the product cost center, the team still has to approve that cost. */
export async function noteChargeForApproval(charge: CostCharge, deps: BillingDeps): Promise<CostApproval | null> {
  if (!costModuleOn(deps.modules)) return null;
  const existing = await deps.store.getCostApproval(charge.runId);
  if (existing) {
    // What is still to be approved follows the run's cost; what was approved stays as it was approved.
    if (existing.status !== 'pending' || existing.costUsd === charge.costUsd) return existing;
    return deps.store.putCostApproval({ ...existing, costUsd: charge.costUsd, updatedAt: nowOf(deps) });
  }
  return deps.store.putCostApproval({
    runId: charge.runId,
    productId: charge.productId,
    costCenter: charge.costCenter,
    costUsd: charge.costUsd,
    status: 'pending',
    approvedBy: null,
    updatedAt: nowOf(deps),
    estimateId: deps.estimate?.estimateId ?? null,
    estimateUsd: deps.estimate?.totalExpectedUsd ?? null,
  });
}

/** Team approves a cost that landed on the product's cost center. */
export async function approveCost(
  input: { productId: string; runId: string; approvedBy: string },
  deps: BillingDeps,
): Promise<CostApproval> {
  assertNoSecrets(input);
  if (!costModuleOn(deps.modules)) {
    throw new BillingError('cost_module_off', ['cost approval runs only when the cost module is listed']);
  }
  if (!input.runId || !RUN_ID_RE.test(input.runId)) throw new BillingError('run_invalid', ['runId is required']);
  const product = await loadProduct(deps, input.productId);
  const approvedBy = requireHandle(input.approvedBy, 'approvedBy');
  assertTeamApprover(product, approvedBy);
  const approval = await deps.store.getCostApproval(input.runId);
  if (!approval || approval.productId !== product.productId) {
    throw new BillingError('cost_not_found', [`no charged cost for run ${input.runId} on product ${product.productId}`]);
  }
  const costCenter = productCostCenter(product);
  if (approval.costCenter !== costCenter) {
    throw new BillingError('billing_not_approved', [
      `charge ${input.runId} is not on product cost center ${costCenter}`,
    ]);
  }
  return deps.store.putCostApproval({
    ...approval,
    status: 'approved',
    approvedBy,
    updatedAt: nowOf(deps),
    estimateId: deps.estimate?.estimateId ?? approval.estimateId ?? null,
    estimateUsd: deps.estimate?.totalExpectedUsd ?? approval.estimateUsd ?? null,
  });
}

export async function productCostView(productId: string, deps: BillingDeps): Promise<{
  productId: string;
  work: ProductWorkState;
  billing: BillingRecord | null;
  costs: CostApproval[];
  estimate: { estimateId: string; totalExpectedUsd: number } | null;
}> {
  await loadProduct(deps, productId);
  return {
    productId,
    work: await deps.store.getWork(productId),
    billing: await deps.store.getBilling(productId),
    costs: await deps.store.listCostApprovals(productId),
    estimate: deps.estimate ?? null,
  };
}
