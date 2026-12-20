// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import { type ChargeLedger, costModuleOn, finishRun, InMemoryChargeLedger } from './cost/charges.ts';
import {
  activateProduct,
  approveBilling,
  approveCost,
  type BillingStore,
  InMemoryBillingStore,
  noteChargeForApproval,
  productCostView,
  requestBilling,
  startWork,
  withdrawBilling,
} from './cost/billing.ts';
import { type FactoryEstimateSource, parseRoleAgents, type RoleAgents } from './cost/factory.ts';
import {
  askFinleyEstimate,
  type EstimateStore,
  InMemoryEstimateStore,
} from './cost/estimates.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Listed optional modules. Cost charging runs only when this includes `cost`. Default: none. */
  modules?: string[];
  charges?: ChargeLedger;
  billing?: BillingStore;
  estimates?: EstimateStore;
  factory?: FactoryEstimateSource;
  roleAgents?: RoleAgents;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');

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

async function billingDeps(deps: PortalDeps, billing: BillingStore, estimates: EstimateStore, productId?: string) {
  const latest = productId ? await estimates.latest(productId) : null;
  return {
    registry: deps.registry,
    store: billing,
    modules: deps.modules,
    estimate: latest ? { estimateId: latest.estimateId, totalExpectedUsd: latest.totalExpectedUsd } : null,
  };
}

export function createPortal(deps: PortalDeps) {
  const charges = deps.charges ?? new InMemoryChargeLedger();
  const billing = deps.billing ?? new InMemoryBillingStore();
  const estimates = deps.estimates ?? new InMemoryEstimateStore();
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FORM);
      }
      if (parts[0] !== 'api') return send(res, 404, { error: 'not_found' });

      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'start' && parts.length === 3) {
        const result = await startWork((await body(req)) as never, await billingDeps(deps, billing, estimates));
        return send(res, 200, result);
      }
      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'finish' && parts.length === 3) {
        const result = await finishRun((await body(req)) as never, {
          registry: deps.registry,
          ledger: charges,
          modules: deps.modules,
        });
        if (result.charge) {
          await noteChargeForApproval(
            result.charge,
            await billingDeps(deps, billing, estimates, result.charge.productId),
          );
        }
        return send(res, 200, result);
      }
      if (parts[1] === 'cost-centers' && req.method === 'GET' && parts[3] === 'charges' && parts.length === 4) {
        const costCenter = decodeURIComponent(parts[2] ?? '');
        return send(res, 200, { costCenter, charges: await charges.listByCostCenter(costCenter) });
      }
      if (parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'POST' && parts.length === 2) {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const input = (await body(req)) as { pm?: string };
        const product = await deps.registry.register(input as never, config.repos.max_per_product);
        if (costModuleOn(deps.modules)) {
          await requestBilling(
            { productId: product.productId, requestedBy: product.pm },
            await billingDeps(deps, billing, estimates, product.productId),
          );
        }
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID());
        return send(res, 201, { product, installLinks: links });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

      if (req.method === 'GET' && parts.length === 3)
        return send(res, 200, { product, ...(await productCostView(id, await billingDeps(deps, billing, estimates, id))) });
      if (req.method === 'POST' && parts[3] === 'activate' && parts.length === 4) {
        return send(res, 200, await activateProduct({ productId: id }, await billingDeps(deps, billing, estimates, id)));
      }
      if (req.method === 'GET' && parts[3] === 'billing' && parts.length === 4) {
        return send(res, 200, await productCostView(id, await billingDeps(deps, billing, estimates, id)));
      }
      if (req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'approve' && parts.length === 5) {
        const payload = (await body(req)) as { approvedBy?: string };
        const record = await approveBilling(
          { productId: id, approvedBy: payload.approvedBy ?? deps.actor(req) },
          await billingDeps(deps, billing, estimates, id),
        );
        return send(res, 200, record);
      }
      if (req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'withdraw' && parts.length === 5) {
        const payload = (await body(req)) as { withdrawnBy?: string };
        const record = await withdrawBilling(
          { productId: id, withdrawnBy: payload.withdrawnBy ?? deps.actor(req) },
          await billingDeps(deps, billing, estimates, id),
        );
        return send(res, 200, record);
      }
      if (req.method === 'GET' && parts[3] === 'estimates' && parts.length === 4) {
        return send(res, 200, { productId: id, estimate: await estimates.latest(id) });
      }
      if (req.method === 'POST' && parts[3] === 'estimates' && parts.length === 4) {
        const payload = (await body(req)) as { stories?: number; deployPoints?: number; jurorCount?: number };
        const estimate = await askFinleyEstimate(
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
            modules: deps.modules,
            nextId: () => randomUUID(),
          },
        );
        return send(res, 200, estimate);
      }
      if (req.method === 'GET' && parts[3] === 'costs' && parts.length === 4) {
        return send(res, 200, await productCostView(id, await billingDeps(deps, billing, estimates, id)));
      }
      if (req.method === 'POST' && parts[3] === 'costs' && parts[5] === 'approve' && parts.length === 6) {
        const payload = (await body(req)) as { approvedBy?: string };
        const approval = await approveCost(
          { productId: id, runId: decodeURIComponent(parts[4] ?? ''), approvedBy: payload.approvedBy ?? deps.actor(req) },
          await billingDeps(deps, billing, estimates, id),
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
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(process.env.PORTAL_DATA_DIR ?? '.portal-data'),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    modules: (process.env.PORTAL_MODULES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    charges: new InMemoryChargeLedger(),
    billing: new InMemoryBillingStore(),
    estimates: new InMemoryEstimateStore(),
    roleAgents: parseRoleAgents(
      process.env.PORTAL_ROLE_AGENTS ? JSON.parse(process.env.PORTAL_ROLE_AGENTS) : null,
    ) ?? undefined,
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
