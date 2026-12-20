// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data;
// PORTAL_FALLBACK_PRODUCT_ID, default fallback)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import type { ProductRegistry } from '../../access/interface.ts';
import { InMemorySmallWorkStore } from './triage/store.ts';
import { InMemoryProductStartState } from './triage/product-state.ts';
import { DEFAULT_FALLBACK_PRODUCT_ID, recordSizeCheck, startSmallWork, submitSmallWork } from './triage/triage.ts';
import type { SizeAssessment } from './triage/size.ts';
import type { StartCheckModule } from './triage/start.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Ad hoc small-work requests after triage. Defaults to an in-memory store. */
  smallWork?: InMemorySmallWorkStore;
  /** Repo-to-product lookup used by triage. Defaults to the registry. */
  productLookup?: ProductRegistry;
  /** Instance id of the product recorded when no registered product claims the repo. Default: fallback. */
  fallbackProductId?: string;
  /** Optional start-check modules. Empty means the start check allows a sized request. */
  startCheckModules?: StartCheckModule[];
  /** Per-product deploy freeze. Defaults to an in-memory store with no product frozen. */
  productStartState?: InMemoryProductStartState;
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
  const e = err as { code?: string; errors?: string[]; message?: string };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'] };
}

export function createPortal(deps: PortalDeps) {
  const smallWork = deps.smallWork ?? new InMemorySmallWorkStore();
  const productLookup = deps.productLookup ?? deps.registry;
  const fallbackProductId = deps.fallbackProductId ?? DEFAULT_FALLBACK_PRODUCT_ID;
  const startCheckModules = deps.startCheckModules ?? [];
  const productStartState = deps.productStartState ?? new InMemoryProductStartState();
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FORM);
      }
      if (parts[0] === 'api' && parts[1] === 'small-work') {
        if (req.method === 'POST' && parts.length === 2) {
          const recorded = await submitSmallWork(
            { registry: productLookup, store: smallWork, fallbackProductId },
            (await body(req)) as never,
          );
          return send(res, 201, recorded);
        }
        if (req.method === 'GET' && parts.length === 2) {
          const backlogOnly = url.searchParams.get('backlog') === '1' || url.searchParams.get('backlog') === 'true';
          return send(res, 200, backlogOnly ? await smallWork.listBacklog() : await smallWork.list());
        }
        if (req.method === 'GET' && parts.length === 3) {
          const recorded = await smallWork.get(parts[2] ?? '');
          if (!recorded) return send(res, 404, { error: 'request_not_found' });
          return send(res, 200, recorded);
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'size-check') {
          const recorded = await recordSizeCheck(smallWork, parts[2] ?? '', (await body(req)) as SizeAssessment);
          return send(res, 200, recorded);
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'start') {
          const recorded = await startSmallWork(
            { store: smallWork, modules: startCheckModules, productState: productStartState },
            parts[2] ?? '',
          );
          return send(res, 200, recorded);
        }
        return send(res, 404, { error: 'not_found' });
      }
      if (parts[0] === 'api' && parts[1] === 'start-state' && parts.length === 3) {
        const productId = parts[2] ?? '';
        if (!productId) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET') return send(res, 200, productStartState.get(productId));
        if (req.method === 'PUT') {
          const payload = (await body(req)) as { deployFreeze?: unknown };
          if (typeof payload.deployFreeze !== 'boolean') {
            return send(res, 400, { error: 'start_state_invalid', errors: ['deployFreeze must be a boolean'] });
          }
          return send(res, 200, productStartState.setDeployFreeze(productId, payload.deployFreeze));
        }
        return send(res, 404, { error: 'not_found' });
      }
      if (parts[0] !== 'api' || parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'POST' && parts.length === 2) {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const product = await deps.registry.register((await body(req)) as never, config.repos.max_per_product);
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID());
        return send(res, 201, { product, installLinks: links });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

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
      if (code === 'lookup_unavailable') return send(res, 503, errorBody(err));
      if (code === 'request_not_found') return send(res, 404, errorBody(err));
      send(res, code && /invalid|rejected/.test(code) ? 400 : 500, errorBody(err));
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
    smallWork: new InMemorySmallWorkStore(),
    fallbackProductId: process.env.PORTAL_FALLBACK_PRODUCT_ID ?? DEFAULT_FALLBACK_PRODUCT_ID,
    productStartState: new InMemoryProductStartState(),
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
