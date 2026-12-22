// In-memory factory for installer tests. Holds no real secrets.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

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
   * and POST refuses a skill that is not in `registeredSkills` with 404 not_found, or one already adopted with
   * 409 already_adopted.
   */
  realSkillShapes?: boolean;
  registeredSkills?: string[];
}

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
  app?: { installedRepos: string[]; permissions: Record<string, string> };
}

export class FakeFactory {
  readonly agents = new Map<string, Agent>();
  readonly helpers = new Map<string, Record<string, unknown>>();
  readonly runs = new Map<string, Record<string, unknown>>();
  readonly writes: Array<{ method: string; path: string }> = [];
  /** Every request the fake received, reads included, so a test can show no wake was made. */
  readonly requests: Array<{ method: string; path: string }> = [];
  readonly opts: FakeFactoryOptions;
  server: Server;
  url = '';
  deviceApproved = false;
  pendingDevice = 'device-code-1';

  constructor(opts: FakeFactoryOptions = {}) {
    this.opts = {
      allowAdmit: true, actor: 'user:admin', skillsAutoAdopt: true, verifyOk: true,
      // The factory house staff Chuck Finley is admitted by default.
      registryExtra: [{ id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'PENDING_DEPLOY' }],
      ...opts,
    };
    this.server = createServer((req, res) => { void this.handle(req, res); });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (this.server.address() as AddressInfo).port;
    this.url = `http://127.0.0.1:${port}`;
    return this.url;
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => this.server.close((e) => e ? reject(e) : resolve()));
  }

  grantApp(id: string, repos: string[], credentials: string[]) {
    const a = this.agents.get(id);
    if (!a) throw new Error(`no agent ${id}`);
    // Each agent's app gets that agent's minimum permissions (docs/it/install-path.md, "GitHub App for each fleet agent").
    const role = id.slice(id.lastIndexOf('-') + 1);
    const minimum: Record<string, Record<string, string>> = {
      flow: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },
      archie: { metadata: 'read', contents: 'read', issues: 'write' },
      cody: { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' },
      rev: { metadata: 'read', contents: 'read', pull_requests: 'write', checks: 'read', statuses: 'read' },
      tessa: { metadata: 'read', contents: 'read', pull_requests: 'write', issues: 'read', checks: 'read', statuses: 'read' },
      thanos: { metadata: 'read', contents: 'read', pull_requests: 'read', issues: 'write', checks: 'read', statuses: 'write', actions: 'read' },
    };
    a.app = { installedRepos: repos, permissions: { ...(minimum[role] ?? minimum.flow!) } };
    a.credentials = [...new Set([...a.credentials, ...credentials])];
  }

  private json(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  private async read(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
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
    const raw = method === 'GET' || method === 'HEAD' ? '' : await this.read(req);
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
        authorization_endpoint: `${this.url}/authorize`,
        token_endpoint: `${this.url}/token`,
        device_authorization_endpoint: `${this.url}/device_authorization`,
        registration_endpoint: `${this.url}/api/v1/auth/register`,
        grant_types_supported: ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:device_code'],
      });
    }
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
      return this.json(res, 201, { client_id: 'client-1' });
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
      this.helpers.set(id, body);
      return this.json(res, 201, body);
    }

    let m = /^\/api\/v1\/registry\/agents\/([^/]+)$/.exec(path);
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
      if (method === 'GET') return this.json(res, 200, { agentId: a.id, managed: true, settings: { soul: a.soul ?? '' } });
      if (method === 'PUT') {
        this.writes.push({ method, path });
        if (typeof body.soul === 'string') a.soul = body.soul;
        return this.json(res, 200, { agentId: a.id, managed: true, settings: { soul: a.soul ?? '' }, changed: ['soul'] });
      }
    }
    m = /^\/api\/v1\/agents\/([^/]+)\/policy$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (!a) return this.json(res, 404, { error: 'not_found' });
      if (method === 'GET') return this.json(res, 200, { ...a.policy, revision: 'p1:test' });
      this.writes.push({ method, path });
      const { revision: _r, ...policy } = body;
      a.policy = policy;
      return this.json(res, 200, { ...a.policy, revision: 'p1:test2' });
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
        if (this.opts.realSkillShapes) return this.json(res, 200, { agentId: a.id, adopted: a.skills, requests: [], revoked: [], available: [] });
        return this.json(res, 200, { items: a.skills });
      }
      this.writes.push({ method, path });
      if (this.opts.realSkillShapes) {
        const skillId = String(body.skillId);
        const version = String(body.version);
        if (!(this.opts.registeredSkills ?? []).includes(skillId + '@' + version)) {
          return this.json(res, 404, { error: 'not_found', skillId, version, message: 'skill ' + skillId + '@' + version + ' is not registered' });
        }
        if (a.skills.some((k) => k.id === skillId && k.version === version)) {
          return this.json(res, 409, { error: 'already_adopted', skillId, version, message: a.id + ' already runs ' + skillId + '@' + version });
        }
        a.skills = a.skills.filter((k) => k.id !== skillId);
        if (this.opts.skillsAutoAdopt) a.skills.push({ id: skillId, version });
        return this.json(res, 201, { agentId: a.id, skillId, version, state: 'requested' });
      }
      if (this.opts.refuseSkills?.includes(String(body.skillId))) return this.json(res, this.opts.refuseSkillStatus ?? 404, { error: this.opts.refuseSkillError ?? 'not_found', skillId: String(body.skillId) });
      if (this.opts.skillsAutoAdopt) a.skills.push({ id: String(body.skillId), version: String(body.version) });
      return this.json(res, 202, { status: 'requested' });
    }
    m = /^\/api\/v1\/keymaster\/agents\/([^/]+)\/credentials$/.exec(path);
    if (m) {
      const a = this.agents.get(decodeURIComponent(m[1]!));
      if (this.opts.realKeymasterShapes) {
        // Declared credentials with a status, plus the agent's GitHub App secrets when stored.
        const items = (a?.credentials ?? []).map((name) => ({ kind: 'static', name, status: 'present', outstanding: false }));
        for (const name of a?.missingCredentials ?? []) items.push({ kind: 'static', name, status: 'missing', outstanding: true });
        return this.json(res, 200, { agentId: decodeURIComponent(m[1]!), summary: {}, credentials: items });
      }
      return this.json(res, 200, { items: (a?.credentials ?? []).map((name) => ({ name, present: true })) });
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
        result = { reached: targets.map((tid) => ({ id: tid, ok: this.opts.verifyOk !== false })) };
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
