// Minimal HTTP head for the portal. Harness-neutral: a deployment puts it behind its own sign-in.
// Local and test runs use an in-memory session cookie so guided setup can require a signed-in owner.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry, slugify, type TeamMember } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import {
  MemorySessionStore, type SessionStore, clearSessionCookie, sessionCookie, sessionFromRequest,
} from './session.ts';
import { checkRepo, isRepoName } from './setup/repo-check.ts';
import { assertNoSecrets } from './secrets/detect.ts';
import { unconfiguredRepoCreator } from '../../access/create-repo.ts';
import { unconfiguredBoardCreator } from '../../access/create-board.ts';
import { unconfiguredFirstCommitWriter } from '../../access/first-commit.ts';
import { unconfiguredRepoVisibility } from '../../access/visibility.ts';
import type { BoardCreator, FirstCommitWriter, RepoCreator, RepoVisibility, RepoVisibilityChecker } from '../../access/interface.ts';
import { AccessLayerError } from '../../access/errors.ts';
import { planNewProduct, type NewProductDefaults } from './setup/new-product.ts';
import { LocalFlowRunner, type FlowRunner } from './setup/flow-run.ts';
import { type AdminSettingsStore, FileAdminSettingsStore, InMemoryAdminSettingsStore } from './admin/store.ts';
import { fillSettings, settingsFromForm, type FleetAdminSettings } from './admin/schema.ts';
import { newProductPlan } from './admin/plan.ts';
import { adminSettingsPage, forbiddenPage, withPortalChrome } from './ui/html.ts';
import { InMemoryApprovalStore } from './approval/store.ts';
import type { ApprovalInput } from './approval/count.ts';
import { parseEpicMap } from './epicmap/validate.ts';
import { parseFrontMatter, type EpicContext } from './dor/validate.ts';
import { checkStories, type StoryToCheck } from './quality/loop.ts';
import { GroomingWorkspace } from './grooming/workspace.ts';
import { formatBreakdown } from './grooming/breakdown.ts';
import { MapCommentStore, type CommentTarget } from './maps/comments.ts';
import { targetExists } from './maps/catalog.ts';
import { mapsIndexPage, portalMapForComments, renderPortalMap } from './maps/page.ts';
import { MapRevisionStore } from './maps/revisions.ts';
import { reviseEpicMapFromComments } from './maps/revise.ts';
import { MapLockStore, LockError } from './maps/lock.ts';
import { resolveProductMap } from './maps/resolve.ts';
import { holdsDecisionAuthority } from './approval/authority.ts';
import { classifyApproval } from './approval/count.ts';
import { isProductMember } from './intake/access.ts';
import { ArchieIntakeStore, IntakeError } from './intake/store.ts';
import { DraftError, DraftStore, publicDraft, type DraftRevision } from './intake/drafts.ts';
import { archieSessionPage, draftPage, intakeForbiddenPage, productPage, productsPage } from './ui/intake.ts';
import { renderMapHtml, type PageLinks } from '../../packages/map-design-system/src/render.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  sessions?: SessionStore;
  settings?: AdminSettingsStore;
  fetch?: typeof fetch;
  /** Fleet admin check; stub treats the local actor as admin. A real deployment uses its admin list. */
  isAdmin?: (req: IncomingMessage) => boolean;
  /** Creates a brand-new product repo through an app installation token. */
  repoCreator?: RepoCreator;
  /** Creates and links the product's project board in the repo that was just created. */
  boardCreator?: BoardCreator;
  /** Writes sdlc.yaml as the first commit on that repo. */
  firstCommit?: FirstCommitWriter;
  /** Records whether Cody and Rev can see the new repo. */
  visibility?: RepoVisibilityChecker;
  /** New-product GitHub and board defaults. When omitted, saved admin settings are used. */
  newProductDefaults?: () => NewProductDefaults | Promise<NewProductDefaults>;
  /** Starts a Flow run with the signed-in person's authorization. The portal never creates repos or boards. */
  flowRunner?: FlowRunner;
  approvals?: InMemoryApprovalStore;
  grooming?: GroomingWorkspace;
  comments?: MapCommentStore;
  revisions?: MapRevisionStore;
  locks?: MapLockStore;
  intake?: ArchieIntakeStore;
  drafts?: DraftStore;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');
const LOGIN = readFileSync(new URL('./ui/login.html', import.meta.url), 'utf8');
const SETUP = readFileSync(new URL('./ui/setup.html', import.meta.url), 'utf8');
const FLOW_CLIENT = readFileSync(new URL('./ui/flow-client.js', import.meta.url), 'utf8');
const FLOW_MASCOT = readFileSync(new URL('./ui/flow-mascot.webp', import.meta.url));

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const SCOPE_RE = /^[a-z0-9][a-z0-9-]*$/;

async function rawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 512_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
}

async function jsonBody(req: IncomingMessage): Promise<unknown> {
  const text = await rawBody(req);
  return text ? JSON.parse(text) : {};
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
  if (code === 'item_not_found' || code === 'grooming_not_found' || code === 'grooming_forbidden' || code === 'comment_forbidden' || code === 'comment_not_found' || code === 'revision_not_found') return 404;
  if (code === 'approval_refused') return 403;
  if (code === 'epic_unapproved' || code === 'map_locked') return 409;
  if (code && /invalid|rejected|not_found/.test(code)) return 400;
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

function loginPage(returnTo: string): string {
  return LOGIN.replace('value="/ui/setup"', `value="${escapeHtml(safeReturnTo(returnTo))}"`);
}

function mapLinks(productId: string, draft: DraftRevision, kind: 'initiative' | 'epic'): PageLinks {
  if (kind === 'initiative' && draft.initiative) {
    const epicHrefs: Record<string, string> = {};
    for (const epic of draft.initiative.epics) {
      epicHrefs[epic.id] = `/ui/products/${productId}/drafts/maps/epic-${epic.number}`;
    }
    return { epicHrefs };
  }
  if (draft.initiative) {
    return {
      initiativeHref: `/ui/products/${productId}/drafts/maps/initiative`,
      initiativeTitle: draft.initiative.initiative.title,
    };
  }
  return {};
}

function publishAfterSubmit(opts: {
  intake: ArchieIntakeStore;
  drafts: DraftStore;
  revisions?: MapRevisionStore;
  productId: string;
  productName: string;
  actor: string;
  prd: string;
}): { session: ReturnType<ArchieIntakeStore['open']>; draft: DraftRevision } {
  const opened = opts.intake.open({
    productId: opts.productId,
    productName: opts.productName,
    actor: opts.actor,
    prd: opts.prd,
  });
  try {
    const draft = opts.drafts.publish({
      productId: opts.productId,
      sessionId: opened.id,
      actor: opts.actor,
      prd: opened.prd,
    });
    const session = opts.intake.attachDraft(opened.id, {
      revision: draft.revision,
      epicCount: draft.epics.length,
      hasInitiative: Boolean(draft.initiative),
    }) ?? opened;
    if (opts.revisions) {
      for (const map of draft.maps) {
        opts.revisions.seed({
          productId: opts.productId,
          mapId: `epic-${map.epicNumber}`,
          data: map.json,
          summary: [`Archie published draft epic map revision ${draft.revision}.`],
        });
      }
    }
    return { session, draft };
  } catch (err) {
    opts.intake.drop(opened.id);
    throw err;
  }
}

function renderDraftMap(productId: string, draft: DraftRevision, which: string): string | null {
  if (which === 'initiative') {
    if (!draft.initiative) return null;
    return renderMapHtml(draft.initiative, undefined, mapLinks(productId, draft, 'initiative'));
  }
  const match = /^epic-(\d+)$/.exec(which);
  if (!match) return null;
  const found = draft.maps.find((map) => map.epicNumber === Number(match[1]));
  if (!found) return null;
  return renderMapHtml(found.json, undefined, mapLinks(productId, draft, 'epic'));
}

async function readPrd(req: IncomingMessage): Promise<string> {
  const raw = await rawBody(req);
  const ctype = String(req.headers['content-type'] ?? '');
  if (ctype.includes('application/json')) {
    const parsed = raw ? JSON.parse(raw) as { prd?: string } : {};
    return String(parsed.prd ?? '');
  }
  return String(new URLSearchParams(raw).get('prd') ?? '');
}

function isForm(req: IncomingMessage): boolean {
  return String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded');
}

export function defaultsFromAdmin(settings: FleetAdminSettings): NewProductDefaults {
  const p = settings.new_product;
  const visibility: RepoVisibility | '' = p.repo_visibility === 'public' || p.repo_visibility === 'internal' || p.repo_visibility === 'private'
    ? p.repo_visibility
    : '';
  return {
    github_org: p.github_org,
    repo_name_rule: p.repo_name_rule,
    repo_visibility: visibility,
    repo_template: p.repo_template,
    board_title_rule: p.board_title_rule,
    board_columns: p.board_columns,
    board_template_project: p.board_template_project,
    base_branch: p.base_branch,
    required_checks: p.required_checks,
  };
}

function chatPlan(settings: FleetAdminSettings, input: { name: string; scope_id: string }) {
  const plan = newProductPlan(settings, input);
  if (!plan.configured) return plan;
  return {
    ...plan,
    boardDescription: plan.boardDescription,
  };
}

export function createPortal(deps: PortalDeps) {
  const sessions = deps.sessions ?? new MemorySessionStore();
  const settingsStore = deps.settings ?? new InMemoryAdminSettingsStore();
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const creator = deps.repoCreator ?? unconfiguredRepoCreator;
  const boards = deps.boardCreator ?? unconfiguredBoardCreator;
  const commits = deps.firstCommit ?? unconfiguredFirstCommitWriter;
  const visibility = deps.visibility ?? unconfiguredRepoVisibility;
  const isAdmin = deps.isAdmin ?? (() => false);
  const flowRunner = deps.flowRunner ?? new LocalFlowRunner({
    registry: deps.registry,
    repoCreator: creator,
    boardCreator: boards,
    firstCommit: commits,
    visibility,
  });
  const grooming = deps.grooming ?? new GroomingWorkspace({ approvals: deps.approvals });
  const approvals = deps.approvals ?? grooming.approvals;
  const comments = deps.comments ?? new MapCommentStore();
  const revisions = deps.revisions ?? new MapRevisionStore();
  const locks = deps.locks ?? new MapLockStore();
  const intake = deps.intake ?? new ArchieIntakeStore();
  const drafts = deps.drafts ?? new DraftStore();

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      const session = sessionFromRequest(sessions, req);
      const settings = await settingsStore.get();
      const admin = Boolean(session) && isAdmin(req);
      const defaults = async () => (await deps.newProductDefaults?.()) ?? defaultsFromAdmin(settings);

      if (req.method === 'GET' && url.pathname === '/') {
        return html(res, 200, withPortalChrome(FORM, settings.company_name, admin));
      }
      if (req.method === 'GET' && url.pathname === '/auth/login') {
        return html(res, 200, loginPage(url.searchParams.get('returnTo') ?? '/ui/setup'));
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
        return html(res, 200, renderSetup(settings.company_name, session.principal));
      }
      if (req.method === 'GET' && parts[0] === 'ui' && parts[1] === 'products' && parts[3] === 'maps') {
        if (!session) {
          const login = LOGIN.replace('value="/ui/setup"', `value="${escapeHtml(url.pathname)}"`);
          return html(res, 401, login);
        }
        const product = await deps.registry.get(parts[2] ?? '');
        if (!product) return send(res, 404, { error: 'product_not_found' });
        if (!(product.team ?? []).some((m) => m.id === session.principal))
          return send(res, 404, { error: 'comment_forbidden' });
        if (parts.length === 4) {
          return html(res, 200, mapsIndexPage({
            productId: product.productId,
            productName: product.name,
            actor: session.principal,
            drafts,
            locks,
          }));
        }
        const mapId = parts[4] ?? '';
        let revision: number | undefined;
        if (parts.length === 7 && parts[5] === 'revisions') {
          revision = Number(parts[6]);
          if (!Number.isInteger(revision) || revision < 1) return send(res, 404, { error: 'not_found' });
        } else if (parts.length !== 5) {
          return send(res, 404, { error: 'not_found' });
        }
        try {
          const latest = await deps.configs.latest(product.productId);
          const config = resolveConfig(latest?.overrides ?? {});
          const page = renderPortalMap({
            productId: product.productId,
            mapId,
            actor: session.principal,
            revision,
            revisions,
            drafts,
            locks,
            team: product.team ?? [],
            authorityRoles: config.approval_rule.roles,
          });
          if (!page) return send(res, 404, { error: 'not_found' });
          return html(res, 200, page);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'revision_not_found' || code === 'revision_invalid') return send(res, 404, { error: 'not_found' });
          throw err;
        }
      }

      if (req.method === 'GET' && url.pathname === '/ui/products') {
        if (!session) return html(res, 401, loginPage('/ui/products'));
        const products = (await deps.registry.list()).filter((p) => isProductMember(p, session.principal));
        return html(res, 200, productsPage({
          company: settings.company_name,
          principal: session.principal,
          isAdmin: admin,
          products,
        }));
      }
      if (parts[0] === 'ui' && parts[1] === 'products' && parts[2]) {
        if (!session) return html(res, 401, loginPage(url.pathname));
        const product = await deps.registry.get(parts[2]);
        if (!product) return send(res, 404, { error: 'product_not_found' });
        if (!isProductMember(product, session.principal)) {
          return html(res, 404, intakeForbiddenPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
          }));
        }
        if (req.method === 'GET' && parts.length === 3) {
          return html(res, 200, productPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product,
            draft: drafts.current(product.productId),
          }));
        }
        if (req.method === 'POST' && parts[3] === 'prd' && parts.length === 4) {
          try {
            const published = publishAfterSubmit({
              intake,
              drafts,
              revisions,
              productId: product.productId,
              productName: product.name,
              actor: session.principal,
              prd: await readPrd(req),
            });
            return redirect(res, `/ui/products/${product.productId}/archie/${published.session.id}`);
          } catch (err) {
            const e = err as { errors?: string[]; message?: string };
            return html(res, 400, productPage({
              company: settings.company_name,
              principal: session.principal,
              isAdmin: admin,
              product,
              draft: drafts.current(product.productId),
              error: (e.errors ?? [e.message ?? 'error']).join(' '),
            }));
          }
        }
        if (req.method === 'GET' && parts[3] === 'archie' && parts[4] && parts.length === 5) {
          const opened = intake.get(parts[4]);
          if (!opened || opened.productId !== product.productId || opened.actor !== session.principal) {
            return send(res, 404, { error: 'session_not_found' });
          }
          const current = drafts.current(product.productId);
          return html(res, 200, archieSessionPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product,
            session: opened,
            draft: current,
            history: drafts.history(product.productId),
          }));
        }
        if (req.method === 'GET' && parts[3] === 'drafts' && parts.length === 4) {
          const current = drafts.current(product.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found' });
          return html(res, 200, draftPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product,
            draft: current,
            history: drafts.history(product.productId),
          }));
        }
        if (req.method === 'GET' && parts[3] === 'drafts' && parts[4] === 'maps' && parts[5] && parts.length === 6) {
          const current = drafts.current(product.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found' });
          const page = renderDraftMap(product.productId, current, parts[5]);
          if (!page) return send(res, 404, { error: 'map_not_found' });
          return html(res, 200, page);
        }
        return send(res, 404, { error: 'not_found' });
      }

      if (req.method === 'GET' && url.pathname === '/ui/admin/settings') {
        if (!session) return html(res, 401, LOGIN);
        if (!admin) return html(res, 403, forbiddenPage(settings.company_name));
        return html(res, 200, adminSettingsPage({
          settings,
          notice: url.searchParams.get('saved') === '1' ? 'Saved.' : null,
          isAdmin: true,
        }));
      }
      if (req.method === 'POST' && url.pathname === '/ui/admin/settings') {
        if (!session) return html(res, 401, LOGIN);
        if (!admin) return html(res, 403, forbiddenPage(settings.company_name));
        const text = await rawBody(req);
        const submitted = isForm(req) ? settingsFromForm(new URLSearchParams(text)) : JSON.parse(text || '{}');
        try {
          await settingsStore.put(submitted, session.principal);
          res.writeHead(303, { location: '/ui/admin/settings?saved=1' });
          return res.end();
        } catch (err) {
          const e = err as { errors?: string[]; message?: string };
          return html(res, 400, adminSettingsPage({
            settings: fillSettings(submitted),
            error: (e.errors ?? [e.message ?? 'error']).join(' '),
            isAdmin: true,
          }));
        }
      }

      if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'settings' && parts.length === 3) {
        if (!session) return send(res, 401, { error: 'unauthorized', message: 'sign in required' });
        if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can read or change the settings'] });
        if (req.method === 'GET') return send(res, 200, settings);
        if (req.method === 'PUT') {
          const saved = await settingsStore.put(await jsonBody(req), session.principal);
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

      if (parts[0] === 'portal-api') {
        if (!session) return send(res, 401, { error: 'unauthorized', message: 'sign in required' });
        if (req.method === 'GET' && url.pathname === '/portal-api/setup-context') {
          const plan = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
          return send(res, 200, {
            principal: session.principal,
            company: settings.company_name,
            newProductConfigured: plan.configured,
            missing: plan.configured ? [] : plan.missing.filter((m) => m.key !== 'name'),
            message: plan.configured ? '' : plan.message,
          });
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/scope-available') {
          const id = url.searchParams.get('id') ?? '';
          if (!SCOPE_RE.test(id)) return send(res, 200, { id, available: false, reason: 'invalid' });
          return send(res, 200, { id, available: (await deps.registry.get(id)) === null });
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/repo-check') {
          const repo = String(((await jsonBody(req)) as { repo?: string }).repo ?? '').trim();
          if (!isRepoName(repo)) return send(res, 400, { error: 'validation_failed', message: 'repo must be owner/name' });
          const config = resolveConfig();
          return send(res, 200, await checkRepo({
            repo, inspector: deps.inspector, apps: deps.apps, optionalAgents: config.agents.optional, fetch: fetchFn,
          }));
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/new-product/plan') {
          const plan = chatPlan(settings, {
            name: url.searchParams.get('name') ?? '',
            scope_id: url.searchParams.get('scope_id') ?? '',
          });
          return send(res, 200, plan);
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/products') {
          const input = (await jsonBody(req)) as Record<string, unknown>;
          const config = resolveConfig();
          const kind = input.kind === 'new' || input.kind === 'existing' ? input.kind : undefined;
          if (kind === 'new') {
            const plan = newProductPlan(settings, {
              name: String(input.name ?? ''),
              scope_id: typeof input.productId === 'string' ? input.productId : undefined,
            });
            if (!plan.configured) return send(res, 409, { error: 'new_product_not_configured', errors: [plan.message], missing: plan.missing });
          }
          const product = await deps.registry.register({
            name: String(input.name ?? ''),
            repos: Array.isArray(input.repos) ? input.repos.map(String) : [],
            techLead: String(input.techLead ?? ''),
            pm: String(input.pm ?? session.principal),
            productId: typeof input.productId === 'string' ? input.productId : undefined,
            purpose: typeof input.purpose === 'string' ? input.purpose : undefined,
            kind,
            owner: session.principal,
            costCenter: typeof input.costCenter === 'string' ? input.costCenter : undefined,
          }, config.repos.max_per_product);
          const flowRun = await flowRunner.start({
            product,
            authorization: { principal: session.principal, sessionId: session.id },
            defaults: await defaults(),
          });
          const saved = await deps.registry.get(product.productId) ?? product;
          return send(res, 201, { product: saved, flowRun });
        }
        if (req.method === 'GET' && parts[1] === 'products' && !parts[2]) {
          const products = (await deps.registry.list()).filter((p) => isProductMember(p, session.principal));
          return send(res, 200, { products });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts.length === 3) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          return send(res, 200, { product: saved, flowRun: saved.flowRun ?? null });
        }
        if (req.method === 'POST' && parts[1] === 'products' && parts[2] && parts[3] === 'prd' && parts.length === 4) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          try {
            const published = publishAfterSubmit({
              intake,
              drafts,
              revisions,
              productId: saved.productId,
              productName: saved.name,
              actor: session.principal,
              prd: await readPrd(req),
            });
            return send(res, 201, {
              session: published.session,
              draft: publicDraft(published.draft),
              history: drafts.history(saved.productId).map((item) => item.revision),
              url: `/ui/products/${saved.productId}/archie/${published.session.id}`,
            });
          } catch (err) {
            if (err instanceof IntakeError || err instanceof DraftError) {
              return send(res, 400, { error: err.code, errors: err.errors });
            }
            throw err;
          }
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'archie' && parts[4] && parts.length === 5) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          const opened = intake.get(parts[4]);
          if (!opened || opened.productId !== saved.productId || opened.actor !== session.principal) {
            return send(res, 404, { error: 'session_not_found' });
          }
          const current = drafts.current(saved.productId);
          return send(res, 200, {
            session: opened,
            draft: current ? publicDraft(current) : null,
            history: drafts.history(saved.productId).map(publicDraft),
          });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'drafts' && parts.length === 4) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          const current = drafts.current(saved.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found' });
          return send(res, 200, {
            draft: publicDraft(current),
            history: drafts.history(saved.productId).map(publicDraft),
          });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'drafts' && parts[4] && parts.length === 5) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          const revision = drafts.get(saved.productId, Number(parts[4]));
          if (!revision) return send(res, 404, { error: 'draft_not_found' });
          return send(res, 200, { draft: publicDraft(revision) });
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
        return send(res, 409, {
          error: 'save_starts_flow',
          errors: ['Save stores the product and starts a Flow run. The portal does not create repos or boards.'],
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
      if (req.method === 'GET' && parts.length === 3) return send(res, 200, { product });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        const v = await deps.configs.put(id, (await jsonBody(req)) as ConfigOverrides, session?.principal ?? deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional), product.repos));

      if (parts[3] === 'maps' && parts[5] === 'comments' && parts.length === 6) {
        const actor = session?.principal ?? deps.actor(req);
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const requested = url.searchParams.get('revision');
        const revision = requested ? Number(requested) : undefined;
        if (requested && (!Number.isInteger(revision) || (revision ?? 0) < 1))
          return send(res, 400, { error: 'comment_invalid', errors: ['revision must be a positive integer'] });
        const catalog = portalMapForComments({ productId: id, mapId, revision, revisions, drafts });
        if (!catalog) return send(res, 404, { error: 'not_found' });
        const currentRevision = catalog.map.kind === 'epic-map'
          ? (revision ?? revisions.current(id, mapId, catalog.data).revision)
          : 1;
        if (req.method === 'GET') {
          const list = comments.list(id, mapId, team, actor, catalog.map.kind === 'epic-map' ? currentRevision : undefined);
          return send(res, 200, { productId: id, mapId, revision: currentRevision, comments: list });
        }
        if (req.method === 'POST') {
          if (locks.isLocked(id, mapId))
            return send(res, 409, { error: 'map_locked', errors: ['this epic map is locked'] });
          if (catalog.map.kind === 'epic-map' && currentRevision !== revisions.current(id, mapId, catalog.data).revision)
            return send(res, 409, { error: 'comment_invalid', errors: ['comment on the current epic map revision'] });
          const input = (await jsonBody(req)) as { target?: CommentTarget; text?: string };
          const target = {
            kind: String(input.target?.kind ?? '') as CommentTarget['kind'],
            id: String(input.target?.id ?? ''),
          };
          if (!targetExists(catalog.map, target.kind, target.id))
            return send(res, 400, { error: 'comment_invalid', errors: ['comment target is not on this map'] });
          const comment = comments.add({
            productId: id,
            mapId,
            team,
            actor,
            target,
            text: String(input.text ?? ''),
            revision: currentRevision,
          });
          return send(res, 201, comment);
        }
      }

      if (parts[3] === 'maps' && parts[5] === 'revisions' && parts.length === 6 && req.method === 'GET') {
        const actor = session?.principal ?? deps.actor(req);
        const team = product.team ?? [];
        comments.list(id, parts[4] ?? '', team, actor);
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        const list = revisions.list(id, mapId, catalog.data);
        const lock = locks.get(id, mapId);
        return send(res, 200, {
          productId: id,
          mapId,
          current: list[list.length - 1]!.revision,
          locked: Boolean(lock),
          lock,
          revisions: list.map((r) => ({
            revision: r.revision,
            summary: r.summary,
            publishedBy: r.publishedBy,
            publishedAt: r.publishedAt,
          })),
        });
      }

      if (parts[3] === 'maps' && parts[5] === 'approve' && parts.length === 6 && req.method === 'POST') {
        if (!session) return send(res, 401, { error: 'unauthorized', message: 'sign in required' });
        const actor = session.principal;
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (!(team.some((member) => member.id === actor)))
          return send(res, 404, { error: 'comment_forbidden' });
        const existing = locks.get(id, mapId);
        if (existing) return send(res, 409, { error: 'map_locked', errors: [`this epic map is already locked at revision ${existing.revision}`], lock: existing });
        const current = revisions.current(id, mapId, catalog.data);
        const input = (await jsonBody(req)) as { revision?: number };
        const revision = Number(input.revision ?? current.revision);
        if (!Number.isInteger(revision) || revision < 1)
          return send(res, 400, { error: 'approval_invalid', errors: ['revision must be a positive integer'] });
        if (revision !== current.revision)
          return send(res, 409, { error: 'approval_invalid', errors: ['approve the current stored revision the team agreed on'] });
        const authority = holdsDecisionAuthority(team, actor, config.approval_rule.roles);
        const decision = classifyApproval(
          { memberId: actor, role: authority.role ?? undefined, version: revision },
          team,
          { roles: config.approval_rule.roles },
          current.revision,
        );
        if (!authority.allowed || !decision.counts) {
          throw new LockError('approval_refused', [authority.reason || decision.reason]);
        }
        const flow = flowRunner.takeOverApprovedMap
          ? await flowRunner.takeOverApprovedMap({
            product,
            mapId,
            revision,
            authorization: { principal: actor, sessionId: session.id },
          })
          : {
            runId: '',
            state: 'failed' as const,
            progress: 'Flow could not take over the approved map.',
            failure: 'No harness is configured to start a Flow run.',
            startedBy: actor,
          };
        const lock = locks.lock({
          productId: id,
          mapId,
          revision,
          approvedBy: actor,
          role: authority.role ?? '',
          lockedAt: new Date().toISOString(),
          flow,
        });
        return send(res, 201, {
          productId: id,
          mapId,
          revision: lock.revision,
          locked: true,
          approvedBy: lock.approvedBy,
          role: lock.role,
          flow: lock.flow,
          href: `/ui/products/${id}/maps/${mapId}`,
        });
      }

      if (parts[3] === 'maps' && parts[5] === 'send-to-archie' && parts.length === 6 && req.method === 'POST') {
        const actor = session?.principal ?? deps.actor(req);
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (locks.isLocked(id, mapId))
          return send(res, 409, { error: 'map_locked', errors: ['this epic map is locked'] });
        const current = revisions.current(id, mapId, catalog.data);
        const pending = comments.unsent(id, mapId, team, actor, current.revision);
        const revised = reviseEpicMapFromComments(current.data, pending);
        const published = revisions.publish({
          productId: id,
          mapId,
          data: revised.data,
          summary: revised.summary,
          publishedBy: 'archie',
        });
        comments.markSent(id, mapId, current.revision);
        return send(res, 201, {
          productId: id,
          mapId,
          revision: published.revision,
          summary: published.summary,
          href: `/ui/products/${id}/maps/${mapId}`,
        });
      }

      if (req.method === 'GET' && parts[3] === 'team' && parts.length === 4)
        return send(res, 200, { productId: id, team: product.team });
      if (req.method === 'PUT' && parts[3] === 'team' && parts.length === 4) {
        const bodyTeam = (await jsonBody(req)) as { team?: TeamMember[] };
        const updated = await deps.registry.setTeam(id, bodyTeam.team ?? []);
        return send(res, 200, { productId: id, team: updated.team });
      }

      if (parts[3] === 'items') {
        const team = product.team ?? [];
        const roles = config.approval_rule.roles;
        if (req.method === 'POST' && parts.length === 4) {
          const input = (await jsonBody(req)) as { id?: string; version?: number };
          const item = approvals.putItem(id, String(input.id ?? ''), Number(input.version ?? 1));
          return send(res, 201, item);
        }
        const itemId = parts[4] ?? '';
        if (!itemId) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET' && parts.length === 5) {
          const item = approvals.getItem(id, itemId);
          if (!item) return send(res, 404, { error: 'item_not_found' });
          return send(res, 200, item);
        }
        if (req.method === 'PUT' && parts.length === 5) {
          const input = (await jsonBody(req)) as { version?: number };
          const item = approvals.putItem(id, itemId, Number(input.version));
          return send(res, 200, item);
        }
        if (parts[5] === 'approvals' && parts.length === 6) {
          if (req.method === 'POST') {
            const input = (await jsonBody(req)) as ApprovalInput;
            const rec = approvals.record(id, itemId, {
              memberId: String(input.memberId ?? ''),
              role: input.role,
              version: Number(input.version),
            }, team, roles);
            return send(res, 201, rec);
          }
          if (req.method === 'GET') {
            const item = approvals.getItem(id, itemId);
            if (!item) return send(res, 404, { error: 'item_not_found' });
            const list = approvals.list(id, itemId, team, roles);
            return send(res, 200, {
              productId: id,
              itemId,
              version: item.version,
              approval_rule: { roles },
              approvals: list,
              counting: list.filter((a) => a.decision.counts),
            });
          }
        }
      }
      if (parts[3] === 'grooming') {
        const actor = deps.actor(req);
        if (req.method === 'POST' && parts[4] === 'propose' && parts.length === 5) {
          const input = (await jsonBody(req)) as { prd?: string; start_number?: number };
          const record = grooming.propose({
            productId: id,
            prd: String(input.prd ?? ''),
            team: product.team ?? [],
            approval_rule: config.approval_rule,
            start_number: input.start_number,
          });
          return send(res, 201, {
            productId: id,
            status: record.proposal.status,
            packet: record.proposal.packet,
            epics: record.proposal.epics.map((e) => e.number),
          });
        }
        if (req.method === 'GET' && parts.length === 4) {
          try {
            const record = grooming.view(id, actor);
            return send(res, 200, {
              productId: id,
              status: record.proposal.status,
              packet: record.proposal.packet,
              epics: record.proposal.epics.map((e) => ({ number: e.number, title: e.title })),
              breakdowns: record.breakdowns,
            });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'grooming_forbidden' || code === 'grooming_not_found')
              return send(res, 404, { error: 'grooming_not_found' });
            throw err;
          }
        }
        if (req.method === 'POST' && parts[4] === 'epics' && parts[6] === 'approve' && parts.length === 7) {
          const epicNumber = Number(parts[5]);
          const input = (await jsonBody(req)) as { actor?: string; role?: string };
          const result = grooming.approveEpic({
            productId: id,
            epicNumber,
            actor: String(input.actor ?? actor),
            role: input.role,
          });
          return send(res, 201, result);
        }
        if (req.method === 'POST' && parts[4] === 'epics' && parts[6] === 'breakdown' && parts.length === 7) {
          const epicNumber = Number(parts[5]);
          try {
            const breakdown = grooming.breakdown(id, epicNumber);
            return send(res, 200, { ...breakdown, text: formatBreakdown(breakdown) });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'epic_unapproved') return send(res, 409, errorBody(err));
            throw err;
          }
        }
      }
      if (req.method === 'POST' && parts[3] === 'ready' && parts.length === 4) {
        const input = (await jsonBody(req)) as {
          stories?: Array<{
            markdown?: string;
            header?: Record<string, unknown>;
            epic?: string | Record<string, unknown>;
            map?: string | Record<string, unknown>;
            mapLabel?: string;
            mapApprovedVersion?: number | null;
          }>;
        };
        const stories: StoryToCheck[] = (input.stories ?? []).map((s) => {
          const ctx: EpicContext = {};
          if (typeof s.epic === 'string') ctx.epic = parseFrontMatter(s.epic);
          else if (s.epic) ctx.epic = s.epic;
          if (typeof s.map === 'string') ctx.map = parseEpicMap(s.map);
          else if (s.map) ctx.map = s.map as never;
          ctx.approval = {
            label: s.mapLabel === 'epic-map:approved' || s.mapLabel === 'epic-map:proposed' ? s.mapLabel : null,
            approved_version: s.mapApprovedVersion ?? null,
          };
          return { markdown: s.markdown, header: s.header, ctx };
        });
        const results = checkStories(stories, { productId: id, config, team: product.team ?? [] });
        return send(res, 200, {
          productId: id,
          ready: results.every((r) => r.ready),
          stories: results,
        });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof AccessLayerError) return send(res, err.status, errorBody(err));
      const code = (err as { code?: string }).code;
      if (code === 'draft_not_found' || code === 'map_not_found') return send(res, 404, errorBody(err));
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
  const dataDir = process.env.PORTAL_DATA_DIR ?? '.portal-data';
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(dataDir),
    settings: new FileAdminSettingsStore(dataDir),
    comments: new MapCommentStore({ dataDir }),
    revisions: new MapRevisionStore({ dataDir }),
    locks: new MapLockStore({ dataDir }),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    sessions: new MemorySessionStore(),
    isAdmin: () => true, // local stub; a deployment checks its admin list
    repoCreator: unconfiguredRepoCreator,
    boardCreator: unconfiguredBoardCreator,
    firstCommit: unconfiguredFirstCommitWriter,
    visibility: unconfiguredRepoVisibility,
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
