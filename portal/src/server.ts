// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Local and test runs use an in-memory session cookie so guided setup can require a signed-in owner.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data;
// PORTAL_FALLBACK_PRODUCT_ID, default fallback)

// List the cost module with FLEET_MODULES=cost or FLEET_CONFIG pointing at { "modules": ["cost"] }.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, ConfigResolver, FileConfigStore, InMemoryLastResolvedLog, type LastResolvedLog } from './config/store.ts';
import { resolveConfig, uxDesignerEnabled, type ConfigOverrides } from './config/schema.ts';
import { gateQaResult } from './qa/gate.ts';
import { type ReviewRoundRecord, startReviewRound } from './config/review-round.ts';
import { InMemoryProductRegistry, slugify } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import { type ChargeLedger, finishRun, InMemoryChargeLedger } from './cost/charges.ts';
import type { ProductRegistry } from '../../access/interface.ts';
import { InMemorySmallWorkStore } from './triage/store.ts';
import { DEFAULT_FALLBACK_PRODUCT_ID, submitSmallWork } from './triage/triage.ts';
import {
  coreRegistration,
  RegistrationError,
  unknownRegistrationKeys,
} from './registry/product.ts';
import {
  applyModuleFields,
  COST_PRODUCT_FIELDS,
  presentProduct,
  readFleetConfig,
  startFleet,
  type StartedFleet,
} from '../../harness/fleet.ts';
import { unconfiguredRepoCreator } from '../../access/create-repo.ts';
import type { RepoCreator } from '../../access/interface.ts';
import { AccessLayerError } from '../../access/errors.ts';
import { confirmNewProduct, planNewProduct, type ConfirmNewProductInput, type NewProductDefaults } from './setup/new-product.ts';
import {
  MemorySessionStore, type SessionStore, clearSessionCookie, sessionCookie, sessionFromRequest,
} from './session.ts';
import { checkRepo, isRepoName } from './setup/repo-check.ts';
import { MemoryFleetSettingsStore, type FleetSettingsStore, newProductPlan } from './setup/settings.ts';
import { assertNoSecrets } from './secrets/detect.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Last resolved settings per product, used when the store is unreachable. */
  lastResolved?: LastResolvedLog;
  /** Listed optional modules. Cost charging runs only when this includes `cost`. Default: none. */
  modules?: string[];
  charges?: ChargeLedger;
  /** Ad hoc small-work requests after triage. Defaults to an in-memory store. */
  smallWork?: InMemorySmallWorkStore;
  /** Repo-to-product lookup used by triage. Defaults to the registry. */
  productLookup?: ProductRegistry;
  /** Instance id of the product recorded when no registered product claims the repo. Default: fallback. */
  fallbackProductId?: string;
  /** Modules loaded at fleet start. Default: none listed, so the cost module stays off. */
  fleet?: StartedFleet;
  /** Creates a brand-new product repo through an app installation token. */
  repoCreator?: RepoCreator;
  /** New-product GitHub defaults (admin settings). Empty until the admin slice fills them. */
  newProductDefaults?: () => NewProductDefaults | Promise<NewProductDefaults>;
  sessions?: SessionStore;
  settings?: FleetSettingsStore;
  fetch?: typeof fetch;
}
const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');
const SETTINGS = readFileSync(new URL('./ui/quality-settings.html', import.meta.url), 'utf8');
const MODULE_OFF: StartedFleet = { modules: new Map(), moduleNames: [], costEnabled: false };

const COST_FIELDS_HTML = `    <label>Cost center <small>(optional; cost module)</small> <input name="costCenter"></label>
    <label>Biller <small>(optional; cost module)</small> <input name="biller"></label>
`;

function registrationForm(fleet: StartedFleet): string {
  return FORM.replace('<!--COST_FIELDS-->', fleet.costEnabled ? COST_FIELDS_HTML : '');
}
const LOGIN = readFileSync(new URL('./ui/login.html', import.meta.url), 'utf8');
const SETUP = readFileSync(new URL('./ui/setup.html', import.meta.url), 'utf8');
const FLOW_CLIENT = readFileSync(new URL('./ui/flow-client.js', import.meta.url), 'utf8');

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

function safeReturnTo(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/ui/setup';
  return value;
}

export function createPortal(deps: PortalDeps) {
  const resolver = new ConfigResolver(deps.configs, deps.lastResolved ?? new InMemoryLastResolvedLog());
  const rounds = new Map<string, ReviewRoundRecord[]>();

  const charges = deps.charges ?? new InMemoryChargeLedger();
  const smallWork = deps.smallWork ?? new InMemorySmallWorkStore();
  const productLookup = deps.productLookup ?? deps.registry;
  const fallbackProductId = deps.fallbackProductId ?? DEFAULT_FALLBACK_PRODUCT_ID;
  // Two drafts switch the optional cost module on differently: #59 loads it through the fleet module list
  // (deps.fleet), #52 lists it in deps.modules. Either switch turns it on.
  let fleetReady: Promise<StartedFleet> | undefined;
  const fleetFor = (): Promise<StartedFleet> => {
    fleetReady ??= (async () => {
      const base = deps.fleet ?? MODULE_OFF;
      if (base.costEnabled || !(deps.modules ?? []).includes('cost')) return base;
      return startFleet({ modules: [...base.moduleNames, 'cost'] });
    })();
    return fleetReady;
  };
  const sessions = deps.sessions ?? new MemorySessionStore();
  const settings = deps.settings ?? new MemoryFleetSettingsStore();
  const fetchFn = deps.fetch ?? globalThis.fetch;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      const session = sessionFromRequest(sessions, req);

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(registrationForm(await fleetFor()));
      }
      if (req.method === 'GET' && url.pathname === '/api/fleet') {
        const f = await fleetFor();
        return send(res, 200, { modules: f.moduleNames, costEnabled: f.costEnabled });
      }
      if (parts[0] === 'api' && parts[1] === 'small-work') {
        if (req.method === 'POST' && parts.length === 2) {
          const recorded = await submitSmallWork(
            { registry: productLookup, store: smallWork, fallbackProductId },
            (await body(req)) as never,
          );
          return send(res, 201, recorded);
        }
        if (req.method === 'GET' && parts.length === 3) {
          const recorded = await smallWork.get(parts[2] ?? '');
          if (!recorded) return send(res, 404, { error: 'request_not_found' });
          return send(res, 200, recorded);
        }
        return send(res, 404, { error: 'not_found' });
      }
      if (parts[0] === 'api' && parts[1] === 'repos' && req.method === 'GET' && parts.length === 4) {
        const repo = `${decodeURIComponent(parts[2] ?? '')}/${decodeURIComponent(parts[3] ?? '')}`;
        const owner = await deps.registry.productForRepo(repo);
        if (!owner) return send(res, 404, { error: 'repo_not_registered' });
        const product = await deps.registry.get(owner.productId);
        const latest = await deps.configs.latest(owner.productId);
        return send(res, 200, {
          repo,
          productId: owner.productId,
          product,
          version: latest?.version ?? 0,
          resolved: resolveConfig(latest?.overrides ?? {}),
        });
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
      if (req.method === 'GET' && (url.pathname === '/ui/setup' || url.pathname === '/ui/register')) {
        if (!session) return html(res, 401, LOGIN);
        if (url.pathname === '/ui/register') return redirect(res, '/ui/setup');
        return html(res, 200, SETUP);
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
          }, config.repos.max_per_product, typeof input.costCenter === 'string' ? { costCenter: input.costCenter } : {});
          return send(res, 201, { product });
        }
        return send(res, 404, { error: 'not_found' });
      }


      const defaults = async () => (await deps.newProductDefaults?.()) ?? {};
      const creator = deps.repoCreator ?? unconfiguredRepoCreator;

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
          defaults: await defaults(),
          input: (await body(req)) as ConfirmNewProductInput,
          maxRepos: config.repos.max_per_product,
        });
        return send(res, 201, out);
      }

      if (req.method === 'GET' && url.pathname === '/settings') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(SETTINGS);
      }
      if (req.method === 'POST' && url.pathname === '/api/qa/gate') {
        const payload = (await body(req)) as { result?: unknown; current_head_sha?: string; productId?: string };
        let config: ReturnType<typeof resolveConfig> | undefined;
        if (payload.productId) {
          const latest = await deps.configs.latest(payload.productId);
          config = resolveConfig(latest?.overrides ?? {});
        }
        const decision = gateQaResult({
          result: payload.result,
          current_head_sha: payload.current_head_sha,
          config,
        });
        return send(res, decision.action === 'hold' ? 400 : 200, decision);
      }
      if (parts[0] !== 'api') return send(res, 404, { error: 'not_found' });

      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'finish' && parts.length === 3) {
        const result = await finishRun((await body(req)) as never, {
          registry: deps.registry,
          ledger: charges,
          modules: deps.modules,
        });
        return send(res, 200, result);
      }
      if (parts[1] === 'cost-centers' && req.method === 'GET' && parts[3] === 'charges' && parts.length === 4) {
        const costCenter = decodeURIComponent(parts[2] ?? '');
        return send(res, 200, { costCenter, charges: await charges.listByCostCenter(costCenter) });
      }
      if (parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'GET' && parts.length === 2)
        return send(res, 200, await deps.registry.list());
      if (req.method === 'POST' && parts.length === 2) {
        // File-backed stores only accept slug product ids, so a missing or unreadable
        // __defaults__ record falls back to the shipped defaults.
        let defaultOverrides: ConfigOverrides = {};
        try { defaultOverrides = (await deps.configs.latest('__defaults__'))?.overrides ?? {}; }
        catch { defaultOverrides = {}; }
        const config = resolveConfig(defaultOverrides);
        const raw = (await body(req)) as Record<string, unknown>;
        const errors = unknownRegistrationKeys(raw, COST_PRODUCT_FIELDS).map((k) => `unknown field ${k}`);
        const extra = applyModuleFields(await fleetFor(), raw, errors);
        if (errors.length) throw new RegistrationError(errors);
        const product = await deps.registry.register(coreRegistration(raw), config.repos.max_per_product, extra);
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional, uxDesignerEnabled(config)), () => randomUUID());
        return send(res, 201, { product: presentProduct(await fleetFor(), product as unknown as Record<string, unknown>), installLinks: links });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

      if (req.method === 'GET' && parts.length === 3) {
        // #59 returns the product record itself; #61 returns it wrapped as { product }. Send both shapes.
        const shown = presentProduct(await fleetFor(), product as unknown as Record<string, unknown>);
        return send(res, 200, { ...shown, product: shown });
      }
      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        const v = await deps.configs.put(id, (await body(req)) as ConfigOverrides, session?.principal ?? deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'POST' && parts[3] === 'review-rounds') {
        const payload = (await body(req)) as { bytes?: number; lines?: number; files?: string[]; round?: number };
        const history = rounds.get(id) ?? [];
        const record = await startReviewRound(
          resolver,
          id,
          { bytes: payload.bytes ?? 4_000, lines: payload.lines, files: payload.files },
          payload.round ?? history.length + 1,
        );
        history.push(record);
        rounds.set(id, history);
        return send(res, 201, record);
      }
      if (req.method === 'GET' && parts[3] === 'review-rounds')
        return send(res, 200, rounds.get(id) ?? []);
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional, uxDesignerEnabled(config)), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional, uxDesignerEnabled(config)), product.repos));
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof AccessLayerError) return send(res, err.status, errorBody(err));
      const code = (err as { code?: string }).code;
      if (code === 'lookup_unavailable') return send(res, 503, errorBody(err));
      const status = code === 'product_not_found' ? 404 : code && /invalid|rejected|required|unavailable/.test(code) ? 400 : 500;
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
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(process.env.PORTAL_DATA_DIR ?? '.portal-data'),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    modules: (process.env.PORTAL_MODULES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    charges: new InMemoryChargeLedger(),
    smallWork: new InMemorySmallWorkStore(),
    fallbackProductId: process.env.PORTAL_FALLBACK_PRODUCT_ID ?? DEFAULT_FALLBACK_PRODUCT_ID,
    fleet,
    repoCreator: unconfiguredRepoCreator,
    newProductDefaults: () => ({}),
    sessions: new MemorySessionStore(),
    settings: new MemoryFleetSettingsStore(),
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
