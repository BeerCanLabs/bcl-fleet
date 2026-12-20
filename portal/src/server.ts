// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)
// List the cost module with FLEET_MODULES=cost or FLEET_CONFIG pointing at { "modules": ["cost"] }.
// Core never imports the cost module; listed modules arrive through the fleet loader.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import {
  coreRegistration,
  InMemoryProductRegistry,
  RegistrationError,
  unknownRegistrationKeys,
} from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import {
  applyModuleFields,
  COST_PRODUCT_FIELDS,
  presentProduct,
  readFleetConfig,
  startFleet,
  type StartedFleet,
} from '../../harness/fleet.ts';
import { fleetAgents } from '../../harness/registration.ts';

type CostFn = (...args: never[]) => unknown;

interface ChargeLedgerLike {
  listByCostCenter(costCenter: string): Promise<unknown[]>;
}

interface EstimateStoreLike {
  latest(productId: string): Promise<{ estimateId: string; totalExpectedUsd: number } | null>;
}

interface BillingStoreLike {
  getWork(productId: string): Promise<{ productId: string; active: boolean; activatedAt: string | null; lastRefusal: unknown }>;
  putWork(state: { productId: string; active: boolean; activatedAt: string | null; lastRefusal: unknown }): Promise<unknown>;
  getRun(runId: string): Promise<{ runId: string; productId: string; startedAt: string } | null>;
  putRun(run: { runId: string; productId: string; startedAt: string }): Promise<unknown>;
}

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Modules loaded at fleet start. Default: none listed, so the cost module stays off. */
  fleet?: StartedFleet;
  charges?: ChargeLedgerLike;
  billing?: BillingStoreLike;
  estimates?: EstimateStoreLike;
  factory?: unknown;
  roleAgents?: unknown;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');
const MODULE_OFF: StartedFleet = {
  modules: new Map(),
  moduleNames: [],
  costEnabled: false,
  contributedAgents: [],
  config: { modules: [] },
};

const COST_FIELDS_HTML = `    <label>Cost center <small>(optional; cost module)</small> <input name="costCenter"></label>
    <label>Cost center owner <small>(optional; same as PM auto-approves billing when the cost module is on)</small> <input name="costCenterOwner"></label>
    <label>Biller <small>(optional; cost module)</small> <input name="biller"></label>
`;

function registrationForm(fleet: StartedFleet): string {
  return FORM.replace('<!--COST_FIELDS-->', fleet.costEnabled ? COST_FIELDS_HTML : '');
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function errorBody(err: unknown) {
  const e = err as { code?: string; errors?: string[]; message?: string; report?: unknown };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'], ...(e.report ? { report: e.report } : {}) };
}

function costNs(fleet: StartedFleet): Record<string, unknown> | null {
  if (!fleet.costEnabled) return null;
  return fleet.modules.get('cost') ?? null;
}

function costFn(ns: Record<string, unknown>, name: string): CostFn {
  const fn = ns[name];
  if (typeof fn !== 'function') throw new Error(`module "cost" must export ${name}`);
  return fn as CostFn;
}

function costCtor<T>(ns: Record<string, unknown>, name: string): new () => T {
  const ctor = ns[name];
  if (typeof ctor !== 'function') throw new Error(`module "cost" must export ${name}`);
  return ctor as new () => T;
}

class ModuleOffWork {
  private work = new Map<string, { productId: string; active: boolean; activatedAt: string | null; lastRefusal: null }>();
  private runs = new Map<string, { runId: string; productId: string; startedAt: string }>();

  activate(productId: string) {
    const state = { productId, active: true, activatedAt: new Date().toISOString(), lastRefusal: null };
    this.work.set(productId, state);
    return state;
  }

  start(runId: string, productId: string) {
    const existing = this.runs.get(runId);
    if (existing) return existing;
    const run = { runId, productId, startedAt: new Date().toISOString() };
    this.runs.set(runId, run);
    if (!this.work.get(productId)?.active) this.activate(productId);
    return run;
  }
}

export function createPortal(deps: PortalDeps) {
  const fleet = deps.fleet ?? MODULE_OFF;
  const ns = costNs(fleet);
  const charges = ns ? (deps.charges ?? new (costCtor<ChargeLedgerLike>(ns, 'InMemoryChargeLedger'))()) : null;
  const billing = ns ? (deps.billing ?? new (costCtor<BillingStoreLike>(ns, 'InMemoryBillingStore'))()) : null;
  const estimates = ns ? (deps.estimates ?? new (costCtor<EstimateStoreLike>(ns, 'InMemoryEstimateStore'))()) : null;
  const moduleOffWork = new ModuleOffWork();

  async function billingDeps(productId?: string) {
    const latest = productId && estimates ? await estimates.latest(productId) : null;
    return {
      registry: deps.registry,
      store: billing,
      modules: fleet.moduleNames,
      estimate: latest ? { estimateId: latest.estimateId, totalExpectedUsd: latest.totalExpectedUsd } : null,
    };
  }

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(registrationForm(fleet));
      }
      if (req.method === 'GET' && url.pathname === '/api/fleet') {
        return send(res, 200, {
          modules: fleet.moduleNames,
          costEnabled: fleet.costEnabled,
          agents: fleetAgents(fleet),
        });
      }
      if (parts[0] !== 'api') return send(res, 404, { error: 'not_found' });

      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'start' && parts.length === 3) {
        const payload = (await body(req)) as { runId?: string; productId?: string };
        if (!ns) {
          if (!payload.productId) return send(res, 400, { error: 'run_invalid', errors: ['productId is required'] });
          const product = await deps.registry.get(payload.productId);
          if (!product) return send(res, 404, { error: 'product_not_found', errors: [`product ${payload.productId} not found`] });
          if (!payload.runId) return send(res, 400, { error: 'run_invalid', errors: ['runId is required'] });
          const run = moduleOffWork.start(payload.runId, product.productId);
          return send(res, 200, { run, charged: false });
        }
        const result = await (costFn(ns, 'startWork') as (input: unknown, d: unknown) => Promise<unknown>)(
          payload,
          await billingDeps(),
        );
        return send(res, 200, result);
      }
      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'finish' && parts.length === 3) {
        const payload = (await body(req)) as { runId?: string; productId?: string; costUsd?: number };
        if (!ns) {
          if (!payload.productId) return send(res, 400, { error: 'run_invalid', errors: ['productId is required'] });
          const product = await deps.registry.get(payload.productId);
          if (!product) return send(res, 404, { error: 'product_not_found', errors: [`product ${payload.productId} not found`] });
          return send(res, 200, {
            run: { runId: payload.runId, productId: payload.productId, costUsd: payload.costUsd },
            charged: false,
            charge: null,
          });
        }
        const result = await (costFn(ns, 'finishRun') as (input: unknown, d: unknown) => Promise<{
          charge: { productId: string } | null;
        }>)(payload, {
          registry: deps.registry,
          ledger: charges,
          modules: fleet.moduleNames,
        });
        if (result.charge) {
          await (costFn(ns, 'noteChargeForApproval') as (charge: unknown, d: unknown) => Promise<unknown>)(
            result.charge,
            await billingDeps(result.charge.productId),
          );
        }
        return send(res, 200, result);
      }
      if (parts[1] === 'cost-centers' && req.method === 'GET' && parts[3] === 'charges' && parts.length === 4) {
        if (!ns || !charges) return send(res, 404, { error: 'not_found' });
        const costCenter = decodeURIComponent(parts[2] ?? '');
        return send(res, 200, { costCenter, charges: await charges.listByCostCenter(costCenter) });
      }
      if (parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'POST' && parts.length === 2) {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const raw = (await body(req)) as Record<string, unknown>;
        const errors = unknownRegistrationKeys(raw, COST_PRODUCT_FIELDS).map((k) => `unknown field ${k}`);
        const extra = applyModuleFields(fleet, raw, errors);
        if (errors.length) throw new RegistrationError(errors);
        const product = await deps.registry.register(coreRegistration(raw), config.repos.max_per_product, extra);
        if (ns) {
          await (costFn(ns, 'requestBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
            { productId: product.productId, requestedBy: product.pm },
            await billingDeps(product.productId),
          );
        }
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID());
        return send(res, 201, { product: presentProduct(fleet, product as unknown as Record<string, unknown>), installLinks: links });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});
      const shown = presentProduct(fleet, product as unknown as Record<string, unknown>);

      if (req.method === 'GET' && parts.length === 3) {
        if (!ns) return send(res, 200, shown);
        const view = await (costFn(ns, 'productCostView') as (productId: string, d: unknown) => Promise<Record<string, unknown>>)(
          id,
          await billingDeps(id),
        );
        return send(res, 200, { ...shown, work: view.work, billing: view.billing, costs: view.costs, estimate: view.estimate });
      }
      if (req.method === 'POST' && parts[3] === 'activate' && parts.length === 4) {
        if (!ns) {
          const work = moduleOffWork.activate(id);
          return send(res, 200, { product: shown, work, billing: null });
        }
        return send(res, 200, await (costFn(ns, 'activateProduct') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id },
          await billingDeps(id),
        ));
      }
      if (ns && req.method === 'GET' && parts[3] === 'billing' && parts.length === 4) {
        return send(res, 200, await (costFn(ns, 'productCostView') as (productId: string, d: unknown) => Promise<unknown>)(
          id,
          await billingDeps(id),
        ));
      }
      if (ns && req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'approve' && parts.length === 5) {
        const payload = (await body(req)) as { approvedBy?: string };
        const record = await (costFn(ns, 'approveBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, approvedBy: payload.approvedBy ?? deps.actor(req) },
          await billingDeps(id),
        );
        return send(res, 200, record);
      }
      if (ns && req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'withdraw' && parts.length === 5) {
        const payload = (await body(req)) as { withdrawnBy?: string };
        const record = await (costFn(ns, 'withdrawBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, withdrawnBy: payload.withdrawnBy ?? deps.actor(req) },
          await billingDeps(id),
        );
        return send(res, 200, record);
      }
      if (ns && estimates && req.method === 'GET' && parts[3] === 'estimates' && parts.length === 4) {
        return send(res, 200, { productId: id, estimate: await estimates.latest(id) });
      }
      if (ns && estimates && req.method === 'POST' && parts[3] === 'estimates' && parts.length === 4) {
        const payload = (await body(req)) as { stories?: number; deployPoints?: number; jurorCount?: number };
        const estimate = await (costFn(ns, 'askFinleyEstimate') as (input: unknown, d: unknown) => Promise<unknown>)(
          {
            productId: id,
            stories: payload.stories ?? 1,
            deployPoints: payload.deployPoints,
            jurorCount: payload.jurorCount,
          },
          {
            registry: deps.registry,
            factory: deps.factory,
            roleAgents: deps.roleAgents,
            store: estimates,
            modules: fleet.moduleNames,
            nextId: () => randomUUID(),
          },
        );
        return send(res, 200, estimate);
      }
      if (ns && req.method === 'GET' && parts[3] === 'costs' && parts.length === 4) {
        return send(res, 200, await (costFn(ns, 'productCostView') as (productId: string, d: unknown) => Promise<unknown>)(
          id,
          await billingDeps(id),
        ));
      }
      if (ns && req.method === 'POST' && parts[3] === 'costs' && parts[5] === 'approve' && parts.length === 6) {
        const payload = (await body(req)) as { approvedBy?: string };
        const approval = await (costFn(ns, 'approveCost') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, runId: decodeURIComponent(parts[4] ?? ''), approvedBy: payload.approvedBy ?? deps.actor(req) },
          await billingDeps(id),
        );
        return send(res, 200, approval);
      }
      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        const v = await deps.configs.put(id, (await body(req)) as ConfigOverrides, deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional), product.repos));
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const status =
        code === 'product_not_found' || code === 'cost_not_found' ? 404
        : code && /billing_not_approved|billing_withdrawn|product_not_active|billing_forbidden/.test(code) ? 409
        : code && /invalid|rejected|required|module_off|forbidden|unpriced|unavailable|missing/.test(code) ? 400
        : 500;
      send(res, status, errorBody(err));
    }
  });
}

/** Inspector used when no adapter is configured: everything reports not installed. */
export const unconfiguredInspector: InstallationInspector = {
  installation: async () => ({ installed: false }),
  probe: async () => ({ ok: false, reason: 'no access adapter configured' }),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORTAL_PORT ?? 8787);
  const fleet = await startFleet(await readFleetConfig());
  const ns = fleet.modules.get('cost');
  const parseRoleAgents = ns && typeof ns.parseRoleAgents === 'function'
    ? ns.parseRoleAgents as (raw: unknown) => unknown
    : null;
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(process.env.PORTAL_DATA_DIR ?? '.portal-data'),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    fleet,
    roleAgents: parseRoleAgents
      ? parseRoleAgents(process.env.PORTAL_ROLE_AGENTS ? JSON.parse(process.env.PORTAL_ROLE_AGENTS) : null) ?? undefined
      : undefined,
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
