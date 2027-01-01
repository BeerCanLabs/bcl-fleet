// In-memory factory for installer tests. Holds no real secrets.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readActions } from '../src/skill-package.ts';

/** The files of a ustar archive (a factory skill package), by path. */
function untar(tar: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let off = 0;
  while (off + 512 <= tar.length) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, n: number) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const prefix = str(345, 155);
    const name = (prefix ? `${prefix}/` : '') + str(0, 100);
    const size = parseInt(str(124, 12).trim() || '0', 8);
    if (str(156, 1) === '0' || str(156, 1) === '') out.set(name.replace(/^\.\//, ''), tar.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

export interface FakeFactoryOptions {
  allowAdmit?: boolean;
  actor?: string;
  catalog?: Array<{ id: string; tier?: string; approved?: boolean; price?: { outputPerMTok: number } }>;
  surfaces?: string[];
  skillsAutoAdopt?: boolean;
  /** Skill ids whose adoption request the factory refuses with 404 (not in its catalog). */
  refuseSkills?: string[];
  /** Status and error the refusal of refuseSkills answers with (default 404 not_found). */
  refuseSkillStatus?: number;
  refuseSkillError?: string;
  verifyOk?: boolean;
  /** Agent ids the reach check answers as not reached. */
  unreachable?: string[];
  /** Registry rows that are not fleet agents, e.g. house staff. */
  registryExtra?: Array<Record<string, unknown>>;
  defaultModel?: string;
  /** Cloud model providers answer (GET /api/v1/models/cloud-providers). Absent: 404, like a factory without the route. */
  cloudProviders?: Array<{ id: string; cloud: string; native: boolean; configured?: boolean }>;
  cloudProvidersStatus?: number;
  /** Answer Keymaster routes in the shapes the real factory returns. */
  realKeymasterShapes?: boolean;
  /**
   * Answer skill routes like a real factory: GET /api/v1/agents/:id/skills returns { adopted, requests, ... },
   * and POST refuses one already adopted with 409 already_adopted.
   */
  realSkillShapes?: boolean;
  /**
   * Skill versions (`id@version`) already in the factory's skill catalog, approved. Like a real factory, adopting a
   * skill that is not in the catalog is refused with 404 not_found, and one not yet approved with 409 skill_not_approved.
   */
  registeredSkills?: string[];
  /**
   * Whether a skill package registered through POST /api/v1/registry/skills is approved at once (its checks passed
   * and an admin approved it). Default true. False: it stays pending, as on a real factory until an admin approves it.
   */
  approveOnRegister?: boolean;
  /**
   * As a factory with approved actions (TSK-722) and its adoption queue: an adoption waits until it is approved, and an
   * action is refused until it is granted. `mayApprove: false`: this person may ask, but not decide.
   * `maySetPolicy: false`: this person may decide on adoptions, but their actions wait for somebody else.
   */
  approvals?: { mayApprove?: boolean; maySetPolicy?: boolean; /** What it says about the deployment of this agent that an approval asked for, instead of `started`. */ apply?: Record<string, { status?: string; reason?: string }> };
  /** Answers that replace the fake's own for a request (method and path), e.g. a 500 from one route. */
  answer?: (method: string, path: string) => { status: number; body: unknown; headers?: Record<string, string> } | undefined;
  /** Offer only device-code sign-in: no factory login page and no authorization endpoint. */
  deviceSignInOnly?: boolean;
  /** Whether the factory has an add-on host (agent-factory docs/design/addon-services.md). Default true; false: PUT answers 501. */
  addonHost?: boolean;
  /** The state an add-on reaches on this factory. Default running. */
  addonState?: 'running' | 'failed' | 'starting';
  /** The health text the factory reports for an add-on that is not running. */
  addonHealth?: string;
  /** How many reads after a PUT still answer `starting` before the add-on reaches addonState. Default 0. */
  addonStartingReads?: number;
  /** How many reads after a PUT (and the starting reads) answer `failed`, as while the app boots, before addonState. */
  addonFailedReads?: number;
  /**
   * Whether agents may call add-ons (default true). False: like a factory from before the feature, which does not list
   * it in its API description, refuses a skill that names an add-on and refuses `addons` in a policy.
   */
  addonCalls?: boolean;
  /** false: a factory that knows no triggers in the settings; 'refused': this person may not set one. */
  agentTriggers?: boolean | 'refused';
  /** Teams (agent-factory TSK-725). Absent: 404, like a factory from before them, which also refuses `teams` in a policy. 'refused': this person may not keep teams. */
  teams?: boolean | 'refused';
  /** How long every request takes, to measure a command against a slow factory. */
  latencyMs?: number;
  /** Requests the factory never answers, as on a stalled connection. */
  stall?: (method: string, path: string) => boolean;
}

/** A Portal image pinned by digest, as the install needs (map d11). Not a real image. */
export const TEST_PORTAL_IMAGE = `registry.example/bcl-fleet-portal@sha256:${'a'.repeat(64)}`;

export interface FakeAddon {
  name: string; path: string; image: string; port: number; healthPath: string; settings: Record<string, string>;
  egress: { routes: string[] };
  state: 'starting' | 'running' | 'failed'; health?: string; revision: number; installedBy: string;
}

// The factory's add-on rules (agent-factory packages/contract/src/addon.ts, validateAddon), ported.
const ADDON_NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const RESERVED_ADDON_NAMES = new Set([
  'api', 'ui', 'bff', 'lens', 'models', 'ws', 'login', 'logout', 'mcp', 'oauth', 'chat', 'garrison', 'connect', 'jwks', 'token', 'authorize', 'revoke',
  'register', 'device', 'device-authorization', 'setup', 'health', 'healthz', 'well-known', 'static', 'assets', 'auth',
  'webhooks', 'hooks', 'admin', 'console', 'factory', 'favicon', 'robots', 'metrics', 'status', 'docs', 'addons', 'routes',
]);
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;
const HEALTH_PATH = /^\/[A-Za-z0-9._~\-/]*$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const FACTORY_ENV = ['ADDON_NAME', 'ADDON_BASE_PATH', 'ADDON_DATA_DIR', 'FACTORY_URL', 'FACTORY_PUBLIC_URL', 'PORT'];
const PROXY_ENV = /^(?:https?|no|all)_proxy$/i;
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|APIKEY|CREDENTIAL|ACCESS_KEY|(?:^|_)KEY(?:$|_))/i;
const URL_USERINFO = /^[a-z][a-z0-9+.-]*:\/\/[^/@\s]*:[^/@\s]*@/i;
const SECRET_VALUE = /^(fk_|fk1:|ghp_|gho_|ghs_|ghu_|github_pat_|sk-|xox[abpr]-|AKIA|ASIA)|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const ROUTE_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function addonErrors(name: string, body: Record<string, unknown>): Array<{ field: string; message: string }> {
  const errors: Array<{ field: string; message: string }> = [];
  if (!ADDON_NAME.test(name)) errors.push({ field: 'name', message: 'an add-on name is a slug of 3 to 32 lowercase letters, digits and -' });
  else if (RESERVED_ADDON_NAMES.has(name)) errors.push({ field: 'name', message: `/${name} is a path the factory already serves` });
  const allowed = new Set(['image', 'port', 'healthPath', 'settings', 'egress']);
  for (const k of Object.keys(body)) if (!allowed.has(k)) errors.push({ field: k, message: 'unknown field' });
  if (typeof body.image !== 'string' || !PINNED_IMAGE.test(body.image)) errors.push({ field: 'image', message: 'image must be pinned by digest: <repository>@sha256:<64 hex>' });
  if (body.port !== undefined && !(Number.isInteger(body.port) && (body.port as number) >= 1 && (body.port as number) <= 65535)) errors.push({ field: 'port', message: 'port is an integer from 1 to 65535' });
  if (body.healthPath !== undefined && !(typeof body.healthPath === 'string' && HEALTH_PATH.test(body.healthPath) && body.healthPath.length <= 128)) errors.push({ field: 'healthPath', message: 'healthPath is a path such as /healthz' });
  const settings = body.settings ?? {};
  if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) errors.push({ field: 'settings', message: 'settings is an object of strings' });
  else {
    for (const [k, v] of Object.entries(settings as Record<string, unknown>)) {
      if (typeof v !== 'string') errors.push({ field: `settings.${k}`, message: 'a setting is a string' });
      else if (!ENV_NAME.test(k)) errors.push({ field: `settings.${k}`, message: 'a setting name is an environment variable name' });
      else if (FACTORY_ENV.includes(k) || PROXY_ENV.test(k)) errors.push({ field: `settings.${k}`, message: `${k} is set by the factory` });
      else if (SECRET_NAME.test(k) || SECRET_VALUE.test(v) || URL_USERINFO.test(v)) errors.push({ field: `settings.${k}`, message: 'a setting may not hold a secret; keep credentials in the Keymaster' });
    }
  }
  if (body.egress !== undefined) {
    const e = body.egress as { routes?: unknown } | null;
    const extra = e && typeof e === 'object' ? Object.keys(e).filter((k) => k !== 'routes') : [];
    if (!e || typeof e !== 'object' || extra.length || (e.routes !== undefined && !(Array.isArray(e.routes) && e.routes.every((r) => typeof r === 'string' && ROUTE_NAME.test(r))))) {
      errors.push({ field: 'egress', message: 'egress is { routes: [<route name>] }' });
    }
  }
  return errors;
}

/** As the factory names it (packages/control-plane/src/webhook-triggers.ts). */
export const hookSecretName = (id: string, ref: string) =>
  `WEBHOOK_SIGNING_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_').slice(0, 40)}_${ref}_${createHash('sha256').update(`${id}\0${ref}`).digest('hex').slice(0, 16).toUpperCase()}`;

interface Agent {
  id: string;
  name?: string;
  houseStaff?: boolean;
  state?: string;
  soul?: string;
  policy: Record<string, unknown>;
  models: { currentModel?: string; models: string[] };
  skills: Array<{ id: string; version: string }>;
  credentials: string[];
  /** Secrets the agent's registry record declares (requires), when the test sets them; absent: the record lists no requires. */
  requires?: string[];
  missingCredentials?: string[];
  triggers?: Array<{ type: string; secretRef: string }>;
  /** Whether a person stored the signing secret of the agent's webhook. */
  hookSecret?: boolean;
  /** Goes up with every policy write; a write that names an older one is refused. */
  policyWrites?: number;
  app?: { installedRepos: string[]; permissions: Record<string, string> };
}

export class FakeFactory {
  readonly agents = new Map<string, Agent>();
  /** What GET /agents/:id/action-grants answers for an agent; a factory without approved actions has none (404). */
  actionGrants = new Map<string, unknown>();
  teams = new Map<string, Record<string, unknown>>();
  /** Ids of deleted teams, which a factory never uses again. */
  deletedTeams: string[] = [];
  /** The approved systems; null when this person may not read them. */
  proposedSystems: string[] = [];
  systems: string[] | null = ['github', 'models', 'discord', 'slack', 'teams', 'buzz'];
  readonly helpers = new Map<string, Record<string, unknown>>();
  readonly runs = new Map<string, Record<string, unknown>>();
  /** The factory's skill catalog: `id@version` -> status. */
  readonly catalogSkills = new Map<string, 'approved' | 'pending'>();
  /** What the catalog says of a registered package, by `id@version`. A test may change it. */
  readonly packages = new Map<string, { packageHash: string; tests: string; retired?: boolean; actions: Array<{ id: string; route: string; method: string; path: string; hold: boolean }> }>();
  /** Adoptions asked for and not decided, by `agent/skill`. */
  readonly requested = new Map<string, { version: string; reason?: string }>();
  /** The approved actions of an agent: `system METHOD path` -> an admin's own hold. */
  readonly granted = new Map<string, Map<string, boolean>>();
  /** Each approval, with the body it came with. */
  readonly approvals: Array<{ path: string; body: Record<string, unknown> }> = [];
  /** Agents started again after an adoption. */
  readonly deployed: string[] = [];
  /** Every skill package registered, with the files it held. */
  readonly skillUploads: Array<{ id: string; version: string; files: string[] }> = [];
  readonly writes: Array<{ method: string; path: string }> = [];
  /** Add-on services installed on this factory, by name. */
  readonly addons = new Map<string, FakeAddon>();
  private addonStartingLeft = new Map<string, number>();
  private addonFailingLeft = new Map<string, number>();
  private addonSettled = new Set<string>();
  /** The body of every PUT /api/v1/addons/:name, in order. */
  readonly addonPutBodies: Array<Record<string, unknown>> = [];
  /** Every policy is refused for this reason. */
  refusePolicy = '';
  /** Called before a policy write is judged, for a test to change the policy in between. */
  beforePolicyWrite?: (id: string) => void;
  /** Add-on calls each registered skill version declares: `METHOD path`, by add-on. */
  private readonly declared = new Map<string, Array<{ addon: string; call: string }>>();
  /** Every request the fake received, reads included, so a test can show no wake was made. */
  readonly requests: Array<{ method: string; path: string }> = [];
  /** Each request with its query, and the most that were open at once. */
  readonly urls: string[] = [];
  maxOpen = 0;
  private open = 0;
  readonly opts: FakeFactoryOptions;
  server: Server;
  url = '';
  deviceApproved = false;
  /** Client ids registered through the registration endpoint. Like the real factory, only these may sign in. */
  readonly clients = new Set<string>();
  /** Client ids sent to the device and token endpoints, refused ones included. */
  readonly clientIdsSeen: string[] = [];
  pendingDevice = 'device-code-1';

  constructor(opts: FakeFactoryOptions = {}) {
    this.opts = {
      allowAdmit: true, actor: 'user:admin', skillsAutoAdopt: true, verifyOk: true,
      // The factory house staff Chuck Finley is admitted by default.
      registryExtra: [{ id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'PENDING_DEPLOY' }],
      ...opts,
    };
    for (const k of this.opts.registeredSkills ?? []) this.catalogSkills.set(k, 'approved');
    this.server = createServer((req, res) => { void this.handle(req, res); });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (this.server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) => this.server.close((e) => e ? reject(e) : resolve()));
  }

  /**
   * PUT and GET /api/v1/addons/:name, with the factory's rules: agent-factory packages/contract/src/addon.ts
   * (validateAddon), ported here because the fleet does not depend on the factory's packages.
   */
  private addon(res: ServerResponse, method: string, name: string, body: Record<string, unknown>) {
    if (method === 'GET') {
      const a = this.addons.get(name);
      if (!a) return this.json(res, 404, { error: 'not_found' });
      const starting = this.addonStartingLeft.get(name) ?? 0;
      const failing = this.addonFailingLeft.get(name) ?? 0;
      if (starting > 0) this.addonStartingLeft.set(name, starting - 1);
      else if (failing > 0) {
        this.addonFailingLeft.set(name, failing - 1);
        a.state = 'failed';
        a.health = this.opts.addonHealth ?? 'HTTP 503';
      } else if (!this.addonSettled.has(name)) this.settle(a);
      return this.json(res, 200, a);
    }
    if (method !== 'PUT') return this.json(res, 405, { error: 'method_not_allowed' });
    this.writes.push({ method, path: `/api/v1/addons/${name}` });
    this.addonPutBodies.push(body);
    if (this.opts.addonHost === false) return this.json(res, 501, { error: 'addons_not_supported', message: 'this factory has no add-on host' });
    const errors = addonErrors(name, body);
    if (errors.length) return this.json(res, 400, { error: 'invalid_addon', errors });
    const current = this.addons.get(name);
    const record: FakeAddon = {
      name, path: `/${name}`, image: String(body.image), port: Number(body.port ?? 8080), healthPath: String(body.healthPath ?? '/healthz'),
      settings: (body.settings ?? {}) as Record<string, string>,
      egress: { routes: ((body.egress as { routes?: string[] } | undefined)?.routes ?? []) },
      state: 'starting', revision: (current?.revision ?? 0) + 1, installedBy: current?.installedBy ?? String(this.opts.actor),
    };
    this.addons.set(name, record);
    this.addonSettled.delete(name);
    const starting = this.opts.addonStartingReads ?? 0;
    this.addonStartingLeft.set(name, starting);
    this.addonFailingLeft.set(name, this.opts.addonFailedReads ?? 0);
    if (starting === 0 && !(this.opts.addonFailedReads ?? 0)) this.settle(record);
    return this.json(res, current ? 200 : 201, record);
  }

  // Like the factory's host: once an add-on has settled it stays so; only a PUT starts it again.
  private settle(a: FakeAddon) {
    this.addonSettled.add(a.name);
    a.state = this.opts.addonState ?? 'running';
    a.health = a.state === 'running' ? 'ok' : (this.opts.addonHealth ?? 'not answering yet');
  }

  /** What a factory admin does to remove an add-on: its grants go with it. */
  removeAddon(name: string) {
    this.addons.delete(name);
    for (const a of this.agents.values()) {
      const { [name]: _gone, ...rest } = (a.policy.addons ?? {}) as Record<string, unknown>;
      if (a.policy.addons) { a.policy.addons = rest; a.policyWrites = (a.policyWrites ?? 0) + 1; }
    }
  }

  /** The factory's rules for `addons` in a policy, or undefined when it takes it. */
  private addonsRefusal(a: Agent, addons: unknown): { status: number; error: string } | undefined {
    if (addons === undefined) return undefined;
    if (this.opts.addonCalls === false) return { status: 400, error: 'unknown policy field addons' };
    const declared = a.skills.flatMap((s) => this.declared.get(`${s.id}@${s.version}`) ?? []);
    for (const [name, grant] of Object.entries(addons as Record<string, { actions?: Array<Record<string, unknown>> }>)) {
      if (!this.addons.has(name)) return { status: 422, error: 'addon_not_installed' };
      for (const act of grant.actions ?? []) {
        if (typeof act.hold !== 'boolean' || Object.keys(act).some((k) => !['method', 'path', 'hold'].includes(k)) || String(act.path).includes('?')) return { status: 400, error: 'invalid_policy' };
        if (!declared.some((d) => d.addon === name && d.call === `${act.method} ${act.path}`)) return { status: 422, error: 'addon_action_not_declared' };
      }
    }
    return undefined;
  }

  /** What guided setup in the Product Portal does for models: gives every agent on the factory a catalog model. */
  chooseModels(model = 'model-standard') {
    for (const a of this.agents.values()) a.models = { currentModel: model, models: [model] };
  }

  grantApp(id: string, repos: string[], credentials: string[]) {
    const a = this.agents.get(id);
    if (!a) throw new Error(`no agent ${id}`);
    // Each agent's app gets that agent's minimum permissions (docs/it/install-path.md, "GitHub App for each fleet agent").
    const role = id.slice(id.lastIndexOf('-') + 1);
    const minimum: Record<string, Record<string, string>> = {
      flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read', administration: 'write', organization_projects: 'write', workflows: 'write' },
      archie: { metadata: 'read', contents: 'read', issues: 'write' },
      cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write' },
      rev: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
      tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read', actions: 'write' },
      thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'write' },
    };
    a.app = { installedRepos: repos, permissions: { ...(minimum[role] ?? minimum.flow!) } };
    a.credentials = [...new Set([...a.credentials, ...credentials])];
  }

  private json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async read(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks);
  }

  /** POST /api/v1/registry/skills with application/gzip, checked like the factory's package check, in short. */
  private registerPackage(res: ServerResponse, buf: Buffer) {
    let files: Map<string, Buffer>;
    try { files = untar(gunzipSync(buf)); } catch { return this.json(res, 422, { error: 'skill_refused', reasons: ['package is not a gzipped tar archive (A19)'] }); }
    const manifest = files.get('skill.yaml')?.toString('utf8');
    if (!manifest) return this.json(res, 422, { error: 'skill_refused', reasons: ['package must contain a skill.yaml at root (A1, A19)'] });
    const field = (k: string) => new RegExp(`^${k}:\\s*(\\S+)`, 'm').exec(manifest)?.[1];
    const reasons: string[] = [];
    if (field('spec') !== '1') reasons.push('skill package skill.yaml must declare spec: 1 (A22)');
    if (!field('smoke')) reasons.push('smoke: skill package must declare a smoke check (SK1, L4)');
    if (![...files.keys()].some((f) => f.startsWith('tests/') || f.includes('/tests/') || (f.split('/').pop() ?? '').startsWith('test_'))) reasons.push('package must contain tests outside vendor/ (A1, A2)');
    const id = field('id') ?? '';
    const version = field('version') ?? '';
    // A skill this factory refuses: the signed-in person may not register it (a factory-side refusal).
    if (this.opts.refuseSkills?.includes(id)) return this.json(res, 403, { error: 'forbidden', message: `registering ${id} is not allowed here` });
    const { actions, issues } = readActions(manifest);
    reasons.push(...issues);
    if (this.opts.addonCalls === false && /addon:/.test(manifest.replace(/#.*$/gm, ''))) reasons.push('manifest.requires.routes.0: "addon:fleet" is not a plain route id');
    if (this.catalogSkills.has(`${id}@${version}`)) reasons.push(`version: ${id}@${version} is already registered; versions are immutable, register a new version`);
    if (reasons.length) return this.json(res, 422, { error: 'skill_refused', reasons });
    this.writes.push({ method: 'POST', path: '/api/v1/registry/skills' });
    const status = this.opts.approveOnRegister === false ? 'pending' : 'approved';
    this.catalogSkills.set(`${id}@${version}`, status);
    this.declared.set(`${id}@${version}`, actions.filter((x) => x.route.startsWith('addon:')).map((x) => ({ addon: x.route.slice(6), call: `${x.method} ${x.path}` })));
    this.packages.set(`${id}@${version}`, { packageHash: createHash('sha256').update(buf).digest('hex'), tests: status === 'approved' ? 'passed' : 'pending-build', actions });
    this.skillUploads.push({ id, version, files: [...files.keys()] });
    return this.json(res, 201, { id, version, status: status === 'approved' ? 'approved' : 'pending', tests: 'pending-build' });
  }

  private authed(req: IncomingMessage): boolean {
    const h = String(req.headers.authorization ?? '');
    return h === 'Bearer test-token' || h.startsWith('Bearer ');
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', this.url || 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    this.requests.push({ method, path });
    this.urls.push(`${method} ${path}${url.search}`);
    this.maxOpen = Math.max(this.maxOpen, ++this.open);
    res.on('close', () => { this.open -= 1; });
    if (this.opts.stall?.(method, path)) return;
    if (this.opts.latencyMs) await new Promise((ok) => setTimeout(ok, this.opts.latencyMs));
    const rawBytes = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await this.read(req);
    const forced = this.opts.answer?.(method, path);
    if (forced) {
      for (const [k, v] of Object.entries(forced.headers ?? {})) res.setHeader(k, v);
      return this.json(res, forced.status, forced.body);
    }
    if (path === '/api/v1/registry/skills' && method === 'POST') {
      if (!this.authed(req)) return this.json(res, 401, { error: 'unauthorized' });
      if (!String(req.headers['content-type'] ?? '').includes('application/gzip')) {
        return this.json(res, 415, { error: 'unsupported_media_type', message: 'skill registration accepts application/json (repository) or application/gzip (package)' });
      }
      return this.registerPackage(res, rawBytes);
    }
    const raw = rawBytes.toString('utf8');
    let body: Record<string, unknown> = {};
    if (raw) {
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
    }

    if (path === '/.well-known/oauth-protected-resource') {
      return this.json(res, 200, { resource: `${this.url}/api`, authorization_servers: [this.url] });
    }
    if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration') {
      return this.json(res, 200, {
        issuer: this.url,
        ...(this.opts.deviceSignInOnly ? {} : { authorization_endpoint: `${this.url}/authorize` }),
        token_endpoint: `${this.url}/token`,
        device_authorization_endpoint: `${this.url}/device_authorization`,
        registration_endpoint: `${this.url}/api/v1/auth/register`,
        grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      });
    }
    if (path === '/login' && this.opts.deviceSignInOnly) return this.json(res, 404, { error: 'not_found' });
    if (path === '/login') {
      const port = url.searchParams.get('cli_port');
      const state = url.searchParams.get('cli_state');
      if (port && state) {
        void fetch(`http://127.0.0.1:${port}/callback?code=login-code&state=${encodeURIComponent(state)}`);
      }
      res.writeHead(200, { 'content-type': 'text/html' }).end('login');
      return;
    }
    if (path === '/api/v1/auth/cli/token' && method === 'POST') {
      return this.json(res, 200, { secret: 'test-token' });
    }
    if (path === '/api/v1/auth/register' && method === 'POST') {
      const id = `client-${this.clients.size + 1}`;
      this.clients.add(id);
      return this.json(res, 201, { client_id: id });
    }
    if ((path === '/device_authorization' || path === '/token') && method === 'POST') {
      const clientId = String(body.client_id ?? '');
      this.clientIdsSeen.push(clientId);
      if (!this.clients.has(clientId)) return this.json(res, 401, { error: 'invalid_client', error_description: 'Unknown or blocked client' });
    }
    if (path === '/device_authorization' && method === 'POST') {
      this.deviceApproved = true;
      return this.json(res, 200, {
        device_code: this.pendingDevice, user_code: 'ABCD-EFGH',
        verification_uri: `${this.url}/device`, verification_uri_complete: `${this.url}/device?user_code=ABCD-EFGH`,
        expires_in: 60, interval: 0,
      });
    }
    if (path === '/token' && method === 'POST') {
      return this.json(res, 200, { access_token: 'test-token', token_type: 'Bearer' });
    }
    if (path === '/authorize') {
      const redirect = url.searchParams.get('redirect_uri');
      const state = url.searchParams.get('state');
      if (redirect && state) {
        res.writeHead(302, { location: `${redirect}?code=oauth-code&state=${encodeURIComponent(state)}` }).end();
        return;
      }
      res.writeHead(200).end('authorize');
      return;
    }

    if (!this.authed(req) && path.startsWith('/api/')) return this.json(res, 401, { error: 'unauthorized' });

    if (path === '/api/v1/whoami') return this.json(res, 200, { actor: this.opts.actor, principal: this.opts.actor, company: 'acme', privileges: { fleet: ['agents.create'] } });
    if (path === '/api/v1/authz/check') {
      const privilege = url.searchParams.get('privilege');
      const allowed = this.opts.allowAdmit !== false || privilege === 'models.read';
      return this.json(res, 200, { allowed: this.opts.allowAdmit === false ? privilege === 'models.read' : true, requiredRole: allowed ? undefined : 'admin' });
    }
    if (path === '/api/v1/models') {
      return this.json(res, 200, { ...(this.opts.defaultModel ? { default: this.opts.defaultModel } : {}), items: this.opts.catalog ?? [
        { id: 'model-economy', tier: 'economy', approved: true, price: { outputPerMTok: 1 } },
        { id: 'model-standard', tier: 'standard', approved: true, price: { outputPerMTok: 8 } },
      ] });
    }
    if (path === '/api/v1/connections') return this.json(res, 200, { items: (this.opts.surfaces ?? ['discord', 'slack', 'buzz']).map((id) => ({ id, provider: id })) });
    if (path === '/api/v1/models/cloud-providers') {
      if (this.opts.cloudProvidersStatus) return this.json(res, this.opts.cloudProvidersStatus, { error: 'discovery_unavailable' });
      if (!this.opts.cloudProviders) return this.json(res, 404, { error: 'not_found' });
      return this.json(res, 200, { providers: this.opts.cloudProviders });
    }
    if (path === '/api/v1/openapi.json') {
      return this.json(res, 200, { openapi: '3.1.0', paths: { '/api/v1/agents': {}, ...(this.opts.addonCalls === false ? {} : { '/api/v1/gatekeeper-egress/addons/assertion': {} }) } });
    }
    if (path === '/api/v1/health') return this.json(res, 200, { release: '2026.12.3', version: '2026.12.3' });
    if (path === '/api/v1/registry/agents' && method === 'GET') {
      return this.json(res, 200, [
        ...[...this.agents.values()].map((a) => ({ id: a.id, name: a.name, ...(a.houseStaff ? { houseStaff: true } : {}), ...(a.state ? { state: a.state } : {}) })),
        ...(this.opts.registryExtra ?? []),
      ]);
    }
    if (path === '/api/v1/agents' && method === 'GET') return this.json(res, 200, { items: [...this.agents.values()].map((a) => ({ id: a.id, name: a.name })) });
    if (path === '/api/v1/agents' && method === 'POST') {
      this.writes.push({ method, path });
      const id = String(body.id);
      this.agents.set(id, { id, name: String(body.name ?? id), state: 'SLEEPING', soul: String(body.soul ?? ''), policy: {}, models: { models: [] }, skills: [], credentials: [] });
      return this.json(res, 201, { id });
    }
    if (path === '/api/v1/systems' && method === 'GET') return this.systems ? this.json(res, 200, { systems: this.systems.map((id) => ({ id, ...(this.proposedSystems.includes(id) ? { status: 'pending' } : { status: 'approved', approvedVersion: 1 }) })) }) : this.json(res, 403, { error: 'forbidden' });
    if (path === '/api/v1/registry/subagents' && method === 'GET') return this.json(res, 200, { items: [...this.helpers.values()] });
    if (path === '/api/v1/registry/subagents' && method === 'POST') {
      this.writes.push({ method, path });
      // Same rules as the factory's helper contract (agent-factory packages/contract/src/subagent.ts): a strict
      // object of id, name, description, prompt and egress, with a non-empty prompt.
      const allowed = new Set(['id', 'name', 'description', 'prompt', 'egress']);
      const unknown = Object.keys(body ?? {}).filter((k) => !allowed.has(k));
      if (unknown.length > 0 || typeof body.prompt !== 'string' || !body.prompt.trim()) {
        return this.json(res, 400, { error: 'invalid_subagent', errors: [...unknown.map((k) => ({ field: k, message: 'unknown field' })), ...(typeof body.prompt === 'string' && body.prompt.trim() ? [] : [{ field: 'prompt', message: 'a helper needs a prompt' }])] });
      }
      const id = String(body.id);
      // Posted again, a helper is replaced; the models an admin approved for it stay.
      const before = this.helpers.get(id);
      this.helpers.set(id, { ...body, ...(before?.approvedModels ? { approvedModels: before.approvedModels } : {}) });
      return this.json(res, before ? 200 : 201, this.helpers.get(id));
    }

    const addonPath = /^\/api\/v1\/addons\/([^/]+)$/.exec(path);
    if (addonPath) return this.addon(res, method, decodeURIComponent(addonPath[1]!), body);

    let m = /^\/api\/v1\/skills\/([^/]+)\/versions\/([^/]+)$/.exec(path);
    if (m && method === 'GET') {
      const key = `${decodeURIComponent(m[1]!)}@${decodeURIComponent(m[2]!)}`;
      const status = this.catalogSkills.get(key);
      const { actions, ...pkg } = this.packages.get(key) ?? {};
      return status ? this.json(res, 200, { id: decodeURIComponent(m[1]!), version: decodeURIComponent(m[2]!), status, ...pkg, ...(actions ? { manifest: { actions } } : {}) }) : this.json(res, 404, { error: 'not_found' });
    }
    m = /^\/api\/v1\/registry\/skills\/([^/]+)\/versions\/([^/]+)\/approve$/.exec(path);
    if (m && method === 'POST' && this.opts.approvals) {
      const key = `${decodeURIComponent(m[1]!)}@${decodeURIComponent(m[2]!)}`;
      if (this.opts.approvals.mayApprove === false) return this.json(res, 403, { error: 'forbidden', requiredRole: 'admin' });
      if (!this.catalogSkills.has(key)) return this.json(res, 404, { error: 'not_found' });
      if (this.catalogSkills.get(key) === 'approved') return this.json(res, 409, { error: 'already_approved' });
      if (this.packages.get(key)?.tests !== 'passed') return this.json(res, 409, { error: this.packages.get(key)?.tests === 'failed' ? 'checks_failed' : 'checks_pending' });
      this.writes.push({ method, path });
      this.approvals.push({ path, body });
      this.catalogSkills.set(key, 'approved');
      return this.json(res, 200, { status: 'approved' });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/skills\/([^/]+)\/adoption\/approve$/.exec(path);
    if (m && method === 'POST' && this.opts.approvals) {
      const [id, skill] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
      const a = this.agents.get(id);
      if (this.opts.approvals.mayApprove === false) return this.json(res, 403, { error: 'forbidden', requiredRole: 'admin' });
      const asked = this.requested.get(`${id}/${skill}`);
      if (!a || !asked) return this.json(res, 409, { error: 'no_request' });
      this.writes.push({ method, path });
      this.approvals.push({ path, body });
      this.requested.delete(`${id}/${skill}`);
      a.skills = [...a.skills.filter((k) => k.id !== skill), { id: skill, version: asked.version }];
      if (this.opts.approvals.maySetPolicy !== false) {
        const grants = this.granted.get(id) ?? new Map<string, boolean>();
        for (const x of this.packages.get(`${skill}@${asked.version}`)?.actions ?? []) {
          const k = `${x.route} ${x.method} ${x.path}`;
          if (((a.policy.routes ?? []) as string[]).includes(x.route) && !grants.has(k)) grants.set(k, false);
        }
        this.granted.set(id, grants);
      }
      const other = body.redeploy !== false ? this.opts.approvals.apply?.[id] : undefined;
      if (body.redeploy !== false && !other) this.deployed.push(id);
      return this.json(res, 200, { agentId: id, skillId: skill, version: asked.version, apply: other ?? { status: body.redeploy === false ? 'skipped' : 'started' } });
    }
    m = /^\/api\/v1\/registry\/agents\/([^/]+)$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      return a ? this.json(res, 200, { ...a, ...(a.requires ? { requires: a.requires, ungated: a.requires, gated: [] } : {}) }) : this.json(res, 404, { error: 'not_found' });
    }
    m = /^\/api\/v1\/registry\/subagents\/([^/]+)$/.exec(path);
    if (m) {
      const h = this.helpers.get(decodeURIComponent(m[1]!));
      return h ? this.json(res, 200, h) : this.json(res, 404, { error: 'not_found' });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/name$/.exec(path);
    if (m && method === 'PUT') {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      this.writes.push({ method, path });
      a.name = String(body.name ?? a.name);
      return this.json(res, 200, { id: a.id, name: a.name });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/settings$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      if (method === 'GET') return this.json(res, 200, { agentId: a.id, managed: true, settings: { soul: a.soul ?? '', ...(a.triggers ? { triggers: a.triggers } : {}) } });
      if (method === 'PUT') {
        this.writes.push({ method, path });
        // As the factory answers (agent-settings.ts): one that is too old knows no triggers, and setting one takes policy.set.
        if ('triggers' in body) {
          if (this.opts.agentTriggers === false) return this.json(res, 400, { error: 'invalid_settings', message: 'unknown setting "triggers"' });
          if (this.opts.agentTriggers === 'refused') return this.json(res, 403, { error: 'triggers_need_admin', message: 'an admin adds or changes it' });
          a.triggers = body.triggers as Agent['triggers'];
          return this.json(res, 200, { agentId: a.id, managed: true, settings: { soul: a.soul ?? '', triggers: a.triggers }, changed: ['triggers'] });
        }
        if (typeof body.soul === 'string') a.soul = body.soul;
        return this.json(res, 200, { agentId: a.id, managed: true, settings: { soul: a.soul ?? '' }, changed: ['soul'] });
      }
    }
    // As the factory answers (agent-factory packages/control-plane/src/team-routes.ts).
    if (path === '/api/v1/teams' && this.opts.teams) {
      if (this.opts.teams === 'refused') return this.json(res, 403, { error: 'forbidden' });
      if (method === 'GET') return this.json(res, 200, { teams: [...this.teams.values()] });
      const id = String(body.id);
      if (this.teams.has(id)) return this.json(res, 409, { error: 'team_exists' });
      if (this.deletedTeams.includes(id)) return this.json(res, 409, { error: 'team_id_used' });
      this.writes.push({ method, path });
      this.teams.set(id, body);
      return this.json(res, 201, { team: { ...body, agents: [] } });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/action-grants$/.exec(path);
    if (m && this.opts.approvals && !this.actionGrants.has(m[1]!)) {
      const id = decodeURIComponent(m[1]!);
      const a = this.agents.get(id);
      if (!a) return this.json(res, 404, { error: 'not_found' });
      const grants = this.granted.get(id) ?? new Map<string, boolean>();
      const declared = a.skills.flatMap((s) => (this.packages.get(`${s.id}@${s.version}`)?.actions ?? []).map((x) => ({ ...x, skillId: s.id })));
      if (method === 'PUT') {
        if (this.opts.approvals.maySetPolicy === false) return this.json(res, 403, { error: 'forbidden', requiredRole: 'policy owner' });
        const actions = body.actions as Array<{ method: string; path: string; hold?: boolean }>;
        const odd = actions.find((x) => !declared.some((d) => d.route === body.system && d.method === x.method && d.path === x.path));
        if (odd) return this.json(res, 422, { error: 'action_not_declared' });
        this.writes.push({ method, path });
        this.approvals.push({ path, body });
        for (const k of [...grants.keys()]) if (k.startsWith(`${String(body.system)} `)) grants.delete(k);
        for (const x of actions) grants.set(`${String(body.system)} ${x.method} ${x.path}`, x.hold === true);
        this.granted.set(id, grants);
      }
      const routes = (a.policy.routes ?? []) as string[];
      const systems = [...new Set([...routes, ...declared.map((d) => d.route)])].filter((x) => x !== 'models' && !x.startsWith('addon:'));
      return this.json(res, 200, { agentId: id, applies: true, systems: systems.map((system) => ({ system, allowed: routes.includes(system), actions: declared.filter((d) => d.route === system).map((d) => {
        const k = `${system} ${d.method} ${d.path}`;
        return { id: d.id, skillId: d.skillId, method: d.method, path: d.path, approved: grants.has(k), hold: d.hold || grants.get(k) === true, declaredHold: d.hold };
      }) })) });
    }
    if (m && method === 'GET') return this.actionGrants.has(m[1]!) ? this.json(res, 200, this.actionGrants.get(m[1]!)) : this.json(res, 404, { error: 'not_found' });
    m = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      if (method === 'GET') return this.json(res, 200, { ...a.policy, revision: `p1:${a.policyWrites ?? 0}` });
      this.beforePolicyWrite?.(a.id);
      const { revision, ...policy } = body;
      if (this.refusePolicy) return this.json(res, 409, { error: this.refusePolicy });
      if (revision !== undefined && revision !== `p1:${a.policyWrites ?? 0}`) return this.json(res, 409, { error: 'policy_revision_conflict' });
      // As the factory does: one env name outside its prefix refuses the whole policy.
      const oddEnv = Object.keys((policy.env as object | undefined) ?? {}).find((name) => !name.startsWith('SDLC_'));
      if (oddEnv) return this.json(res, 400, { error: `env name ${oddEnv} is not allowed: names start with SDLC_` });
      if (policy.teams !== undefined && !this.opts.teams) return this.json(res, 400, { error: 'unknown policy field teams' });
      const unknownTeam = (policy.teams as string[] | undefined)?.find((t) => !this.teams.has(t));
      if (unknownTeam) return this.json(res, 422, { error: 'unknown_team', team: unknownTeam });
      const refused = this.addonsRefusal(a, policy.addons);
      if (refused) return this.json(res, refused.status, { error: refused.error });
      this.writes.push({ method, path });
      a.policy = policy;
      a.policyWrites = (a.policyWrites ?? 0) + 1;
      return this.json(res, 200, { ...a.policy, revision: `p1:${a.policyWrites}` });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      if (method === 'GET') return this.json(res, 200, a.models);
      this.writes.push({ method, path });
      a.models = { currentModel: String(body.currentModel ?? ''), models: Array.isArray(body.models) ? body.models.map(String) : [] };
      return this.json(res, 200, a.models);
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/skills$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      if (method === 'GET') {
        if (this.opts.realSkillShapes || this.opts.approvals) return this.json(res, 200, { agentId: a.id, adopted: a.skills, requests: [...this.requested].filter(([k]) => k.startsWith(`${a.id}/`)).map(([k, r]) => ({ agentId: a.id, skillId: k.slice(a.id.length + 1), state: 'requested', ...r })), revoked: [], available: [] });
        return this.json(res, 200, { items: a.skills });
      }
      this.writes.push({ method, path });
      const skillId = String(body.skillId);
      const version = String(body.version);
      if (!this.opts.realSkillShapes && this.opts.refuseSkills?.includes(skillId)) return this.json(res, this.opts.refuseSkillStatus ?? 404, { error: this.opts.refuseSkillError ?? 'not_found', skillId });
      // Like the real factory: only a skill in the catalog can be adopted, and only an approved version.
      const inCatalog = this.catalogSkills.get(skillId + '@' + version);
      if (!inCatalog) return this.json(res, 404, { error: 'not_found', skillId, version, message: 'skill ' + skillId + '@' + version + ' is not registered' });
      if (inCatalog !== 'approved') return this.json(res, 409, { error: 'skill_not_approved', skillId, version });
      if (this.opts.approvals) {
        if (a.skills.some((k) => k.id === skillId && k.version === version)) return this.json(res, 409, { error: 'already_adopted', skillId, version });
        this.requested.set(`${a.id}/${skillId}`, { version, ...(typeof body.reason === 'string' ? { reason: body.reason } : {}) });
        return this.json(res, 201, { agentId: a.id, skillId, version, state: 'requested' });
      }
      if (this.opts.realSkillShapes) {
        if (a.skills.some((k) => k.id === skillId && k.version === version)) {
          return this.json(res, 409, { error: 'already_adopted', skillId, version, message: a.id + ' already runs ' + skillId + '@' + version });
        }
        a.skills = a.skills.filter((k) => k.id !== skillId);
        if (this.opts.skillsAutoAdopt) a.skills.push({ id: skillId, version });
        return this.json(res, 201, { agentId: a.id, skillId, version, state: 'requested' });
      }
      if (this.opts.skillsAutoAdopt) a.skills.push({ id: skillId, version });
      return this.json(res, 202, { status: 'requested' });
    }
    m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/credentials$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (this.opts.realKeymasterShapes) {
        // Declared credentials with a status, plus the agent's GitHub App secrets when stored.
        const items = (a?.credentials ?? []).map((name) => ({ kind: 'static', name, status: 'present', outstanding: false }));
        for (const name of a?.missingCredentials ?? []) items.push({ kind: 'static', name, status: 'missing', outstanding: true });
        for (const t of a?.triggers ?? []) items.push({ kind: 'static', name: hookSecretName(a!.id, t.secretRef), status: a!.hookSecret ? 'present' : 'missing', outstanding: !a!.hookSecret });
        return this.json(res, 200, { agentId: decodeURIComponent(m[1]!), summary: {}, credentials: items });
      }
      return this.json(res, 200, { items: (a?.credentials ?? []).map((name) => ({ name, present: true })) });
    }
    m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/credentials\/([^/]+)$/.exec(path);
    if (m && method === 'POST') {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a?.triggers?.some((t) => hookSecretName(a.id, t.secretRef) === decodeURIComponent(m![2]!))) return this.json(res, 404, { error: 'not_declared' });
      a.hookSecret = true;
      return this.json(res, 201, { ok: true });
    }
    m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/github-app\/installations$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (this.opts.realKeymasterShapes) {
        if (!a) return this.json(res, 404, { error: 'not_found' });
        const owners = a.app ? [{ org: 'acme', installed: true, repositories: a.app.installedRepos, permissions: a.app.permissions }] : [];
        return this.json(res, 200, { agentId: decodeURIComponent(m[1]!), configured: Boolean(a.app), owners });
      }
      if (!a?.app) return this.json(res, 404, { error: 'not_found' });
      return this.json(res, 200, { repositories: a.app.installedRepos, permissions: a.app.permissions });
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/wake$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]!);
      const runId = `run-${this.runs.size + 1}`;
      const input = (body.input ?? {}) as Record<string, unknown>;
      const check = String(input.check ?? '');
      let result: Record<string, unknown> = { ready: true, skills: this.agents.get(id)?.skills ?? [] };
      if (check === 'reach') {
        const targets = Array.isArray(input.targets) ? input.targets.map(String) : [];
        result = { reached: targets.map((tid) => ({ id: tid, ok: this.opts.verifyOk !== false && !this.opts.unreachable?.includes(tid) })) };
      }
      if (check === 'smoke-open') result = { pr: 7, number: 7, repo: input.repo };
      if (check === 'smoke-review') result = { reviewed: this.opts.verifyOk !== false, verdict: 'approve' };
      if (check === 'smoke-close') result = { closed: true };
      this.runs.set(runId, { id: runId, state: this.opts.verifyOk === false && check === 'health' ? 'FAILED' : 'DONE', result });
      return this.json(res, 202, { runId, id: runId });
    }
    m = /^\/api\/v1\/runs\/([^/]+)$/.exec(path);
    if (m) {
      const run = this.runs.get(decodeURIComponent(m[1]!));
      return run ? this.json(res, 200, run) : this.json(res, 404, { error: 'not_found' });
    }

    this.json(res, 404, { error: 'not_found', path });
  }
}
