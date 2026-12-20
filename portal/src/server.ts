// Minimal HTTP head for the portal. Harness-neutral: a deployment puts it behind its own sign-in.
// Local and test runs use an in-memory session cookie so guided setup can require a signed-in owner.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry, slugify } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import {
  MemorySessionStore, type SessionStore, clearSessionCookie, sessionCookie, sessionFromRequest,
} from './session.ts';
import { checkRepo, isRepoName } from './setup/repo-check.ts';
import { MemoryFleetSettingsStore, type FleetSettingsStore, newProductPlan } from './setup/settings.ts';
import { assertNoSecrets } from './secrets/detect.ts';
import { unconfiguredRepoCreator } from '../../access/create-repo.ts';
import { unconfiguredBoardCreator } from '../../access/create-board.ts';
import { unconfiguredFirstCommitWriter } from '../../access/first-commit.ts';
import { unconfiguredRepoVisibility } from '../../access/visibility.ts';
import type { BoardCreator, FirstCommitWriter, RepoCreator, RepoVisibilityChecker } from '../../access/interface.ts';
import { AccessLayerError } from '../../access/errors.ts';
import { confirmNewProduct, planNewProduct, type ConfirmNewProductInput, type NewProductDefaults } from './setup/new-product.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  sessions?: SessionStore;
  settings?: FleetSettingsStore;
  fetch?: typeof fetch;
  /** Creates a brand-new product repo through an app installation token. */
  repoCreator?: RepoCreator;
  /** Creates and links the product's project board in the repo that was just created. */
  boardCreator?: BoardCreator;
  /** Writes sdlc.yaml as the first commit on that repo. */
  firstCommit?: FirstCommitWriter;
  /** Records whether Cody and Rev can see the new repo. */
  visibility?: RepoVisibilityChecker;
  /** New-product GitHub and board defaults (admin settings). Empty until the admin slice fills them. */
  newProductDefaults?: () => NewProductDefaults | Promise<NewProductDefaults>;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');
const LOGIN = readFileSync(new URL('./ui/login.html', import.meta.url), 'utf8');
const SETUP = readFileSync(new URL('./ui/setup.html', import.meta.url), 'utf8');
const FLOW_CLIENT = readFileSync(new URL('./ui/flow-client.js', import.meta.url), 'utf8');
const FLOW_MASCOT = readFileSync(new URL('./ui/flow-mascot.webp', import.meta.url));

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const SCOPE_RE = /^[a-z0-9][a-z0-9-]*$/;

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

async function rawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return Buffer.concat(chunks).toString('utf8');
}

function send(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(data));
}

function html(res: ServerResponse, status: number, page: string, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(page);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { location, ...headers });
  res.end();
}

function errorBody(err: unknown) {
  const e = err as { code?: string; errors?: string[]; message?: string };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'] };
}

function statusFor(err: unknown): number {
  if (err instanceof AccessLayerError) return err.status;
  const code = (err as { code?: string }).code;
  if (code && /invalid|rejected/.test(code)) return 400;
  return 500;
}

function safeReturnTo(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/ui/setup';
  return value;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}

function wordmark(company: string): string {
  const name = company.trim();
  if (!name) return '<a class="wordmark" id="wordmark" href="/ui/setup">Product portal</a>';
  return `<a class="wordmark" id="wordmark" href="/ui/setup"><span class="co">${escapeHtml(name)}</span><span class="sep" aria-hidden="true">|</span><span class="portal">Product portal</span></a>`;
}

function renderSetup(company: string, principal: string): string {
  return SETUP.replace('<!--WORDMARK-->', wordmark(company)).replace('<!--WHO-->', escapeHtml(principal));
}

export function createPortal(deps: PortalDeps) {
  const sessions = deps.sessions ?? new MemorySessionStore();
  const settings = deps.settings ?? new MemoryFleetSettingsStore();
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const creator = deps.repoCreator ?? unconfiguredRepoCreator;
  const boards = deps.boardCreator ?? unconfiguredBoardCreator;
  const commits = deps.firstCommit ?? unconfiguredFirstCommitWriter;
  const visibility = deps.visibility ?? unconfiguredRepoVisibility;
  const defaults = async () => (await deps.newProductDefaults?.()) ?? {};

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      const session = sessionFromRequest(sessions, req);

      if (req.method === 'GET' && url.pathname === '/') {
        return html(res, 200, FORM);
      }
      if (req.method === 'GET' && url.pathname === '/auth/login') {
        return html(res, 200, LOGIN);
      }
      if (req.method === 'POST' && url.pathname === '/auth/login') {
        const raw = await rawBody(req);
        const ctype = String(req.headers['content-type'] ?? '');
        let principal = '';
        let returnTo = '/ui/setup';
        if (ctype.includes('application/json')) {
          const parsed = raw ? JSON.parse(raw) as { principal?: string; returnTo?: string } : {};
          principal = String(parsed.principal ?? '').trim();
          returnTo = safeReturnTo(parsed.returnTo ?? null);
        } else {
          const form = new URLSearchParams(raw);
          principal = String(form.get('principal') ?? '').trim();
          returnTo = safeReturnTo(form.get('returnTo'));
        }
        assertNoSecrets({ principal });
        if (!HANDLE_RE.test(principal)) return send(res, 400, { error: 'validation_failed', message: 'principal is required' });
        const created = sessions.create(principal);
        return redirect(res, returnTo, { 'set-cookie': sessionCookie(created.id) });
      }
      if (req.method === 'POST' && url.pathname === '/auth/logout') {
        if (session) sessions.delete(session.id);
        return redirect(res, '/auth/login', { 'set-cookie': clearSessionCookie() });
      }
      if (req.method === 'GET' && url.pathname === '/ui/flow-client.js') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        return res.end(FLOW_CLIENT);
      }
      if (req.method === 'GET' && url.pathname === '/ui/flow-mascot.webp') {
        res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'no-cache' });
        return res.end(FLOW_MASCOT);
      }
      if (req.method === 'GET' && (url.pathname === '/ui/setup' || url.pathname === '/ui/register')) {
        if (!session) return html(res, 401, LOGIN);
        if (url.pathname === '/ui/register') return redirect(res, '/ui/setup');
        const company = (await settings.get()).companyName;
        return html(res, 200, renderSetup(company, session.principal));
      }

      if (parts[0] === 'portal-api') {
        if (!session) return send(res, 401, { error: 'unauthorized', message: 'sign in required' });
        if (req.method === 'GET' && url.pathname === '/portal-api/setup-context') {
          const s = await settings.get();
          return send(res, 200, {
            principal: session.principal,
            company: s.companyName,
            newProductConfigured: newProductPlan(s, { name: 'x', scope_id: 'x' }).configured,
          });
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/scope-available') {
          const id = url.searchParams.get('id') ?? '';
          if (!SCOPE_RE.test(id)) return send(res, 200, { id, available: false, reason: 'invalid' });
          return send(res, 200, { id, available: (await deps.registry.get(id)) === null });
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/repo-check') {
          const repo = String(((await body(req)) as { repo?: string }).repo ?? '').trim();
          if (!isRepoName(repo)) return send(res, 400, { error: 'validation_failed', message: 'repo must be owner/name' });
          const config = resolveConfig();
          return send(res, 200, await checkRepo({
            repo, inspector: deps.inspector, apps: deps.apps, optionalAgents: config.agents.optional, fetch: fetchFn,
          }));
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/new-product/plan') {
          const s = await settings.get();
          const plan = newProductPlan(s, { name: url.searchParams.get('name') ?? '', scope_id: url.searchParams.get('scope_id') ?? '' });
          return send(res, 200, plan);
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/products') {
          const input = (await body(req)) as Record<string, unknown>;
          const config = resolveConfig();
          const product = await deps.registry.register({
            name: String(input.name ?? ''),
            repos: Array.isArray(input.repos) ? input.repos.map(String) : [],
            techLead: String(input.techLead ?? ''),
            pm: String(input.pm ?? session.principal),
            productId: typeof input.productId === 'string' ? input.productId : undefined,
            purpose: typeof input.purpose === 'string' ? input.purpose : undefined,
            kind: input.kind === 'new' || input.kind === 'existing' ? input.kind : undefined,
            owner: session.principal,
            costCenter: typeof input.costCenter === 'string' ? input.costCenter : undefined,
          }, config.repos.max_per_product);
          return send(res, 201, { product });
        }
        return send(res, 404, { error: 'not_found' });
      }

      if (req.method === 'GET' && url.pathname === '/api/setup/new-product/plan') {
        const plan = planNewProduct(await defaults(), {
          name: url.searchParams.get('name') ?? '',
          scope_id: url.searchParams.get('scope_id') ?? slugify(url.searchParams.get('name') ?? ''),
        });
        return send(res, 200, plan);
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/new-product/confirm') {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const out = await confirmNewProduct({
          registry: deps.registry,
          repoCreator: creator,
          boardCreator: boards,
          firstCommit: commits,
          visibility,
          defaults: await defaults(),
          input: (await body(req)) as ConfirmNewProductInput,
          maxRepos: config.repos.max_per_product,
        });
        return send(res, 201, out);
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
      if (req.method === 'GET' && parts.length === 3) return send(res, 200, { product });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        const v = await deps.configs.put(id, (await body(req)) as ConfigOverrides, session?.principal ?? deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional), product.repos));
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      send(res, statusFor(err), errorBody(err));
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
    sessions: new MemorySessionStore(),
    settings: new MemoryFleetSettingsStore(),
    repoCreator: unconfiguredRepoCreator,
    boardCreator: unconfiguredBoardCreator,
    firstCommit: unconfiguredFirstCommitWriter,
    visibility: unconfiguredRepoVisibility,
    newProductDefaults: () => ({}),
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
