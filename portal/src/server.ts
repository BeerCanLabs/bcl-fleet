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
import { type AdminSettingsStore, FileAdminSettingsStore } from './admin/store.ts';
import { fillSettings, settingsFromForm } from './admin/schema.ts';
import { newProductPlan } from './admin/plan.ts';
import { adminSettingsPage, forbiddenPage, setupPage, withPortalChrome } from './ui/html.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  settings: AdminSettingsStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Fleet admin check; stub treats the local actor as admin. A real deployment uses its admin list. */
  isAdmin: (req: IncomingMessage) => boolean;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');

async function rawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await rawBody(req);
  return text ? JSON.parse(text) : {};
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function sendHtml(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(html);
}

function errorBody(err: unknown) {
  const e = err as { code?: string; errors?: string[]; message?: string };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'] };
}

function isForm(req: IncomingMessage): boolean {
  return String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded');
}

export function createPortal(deps: PortalDeps) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      const settings = await deps.settings.get();
      const admin = deps.isAdmin(req);

      if (req.method === 'GET' && url.pathname === '/') {
        return sendHtml(res, 200, withPortalChrome(FORM, settings.company_name, admin));
      }

      if (req.method === 'GET' && url.pathname === '/ui/admin/settings') {
        if (!admin) return sendHtml(res, 403, forbiddenPage(settings.company_name));
        return sendHtml(res, 200, adminSettingsPage({
          settings,
          notice: url.searchParams.get('saved') === '1' ? 'Saved.' : null,
          isAdmin: true,
        }));
      }
      if (req.method === 'POST' && url.pathname === '/ui/admin/settings') {
        if (!admin) return sendHtml(res, 403, forbiddenPage(settings.company_name));
        const text = await rawBody(req);
        const submitted = isForm(req) ? settingsFromForm(new URLSearchParams(text)) : JSON.parse(text || '{}');
        try {
          await deps.settings.put(submitted, deps.actor(req));
          res.writeHead(303, { location: '/ui/admin/settings?saved=1' });
          return res.end();
        } catch (err) {
          const e = err as { errors?: string[]; message?: string };
          return sendHtml(res, 400, adminSettingsPage({
            settings: fillSettings(submitted),
            error: (e.errors ?? [e.message ?? 'error']).join(' '),
            isAdmin: true,
          }));
        }
      }

      if (req.method === 'GET' && url.pathname === '/ui/setup') {
        const name = url.searchParams.get('name') ?? '';
        const plan = name ? newProductPlan(settings, { name, scope_id: url.searchParams.get('scope_id') ?? undefined }) : null;
        return sendHtml(res, 200, setupPage({ company: settings.company_name, isAdmin: admin, name, plan }));
      }

      if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'settings' && parts.length === 3) {
        if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can read or change the settings'] });
        if (req.method === 'GET') return send(res, 200, settings);
        if (req.method === 'PUT') {
          const saved = await deps.settings.put(await jsonBody(req), deps.actor(req));
          return send(res, 200, saved);
        }
        return send(res, 404, { error: 'not_found' });
      }

      if (req.method === 'GET' && url.pathname === '/api/new-product/plan') {
        const plan = newProductPlan(settings, {
          name: url.searchParams.get('name') ?? '',
          scope_id: url.searchParams.get('scope_id') ?? undefined,
        });
        return send(res, plan.configured ? 200 : 409, plan);
      }

      if (req.method === 'GET' && url.pathname === '/api/setup-context') {
        const plan = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
        return send(res, 200, {
          company_name: settings.company_name,
          wordmark: settings.company_name.trim() ? `${settings.company_name.trim()} | Product portal` : 'Product portal',
          isAdmin: admin,
          newProductConfigured: plan.configured,
          missing: plan.configured ? [] : plan.missing.filter((m) => m.key !== 'name'),
          message: plan.configured ? '' : plan.message,
        });
      }

      if (parts[0] !== 'api' || parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'POST' && parts.length === 2) {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const product = await deps.registry.register((await jsonBody(req)) as never, config.repos.max_per_product);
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
        const v = await deps.configs.put(id, (await jsonBody(req)) as ConfigOverrides, deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional), product.repos));
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      const code = (err as { code?: string }).code;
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
  const dataDir = process.env.PORTAL_DATA_DIR ?? '.portal-data';
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(dataDir),
    settings: new FileAdminSettingsStore(dataDir),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    isAdmin: () => true, // local stub; a deployment checks its admin list
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
