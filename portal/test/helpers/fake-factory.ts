// A stand-in for the factory's sign-in, agents and runs, for tests of what the portal starts. Records every call; never a real factory.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { TeamsFactory } from './teams-factory.ts';

export type Call = { method: string; path: string; auth: string; body: unknown };

export interface FactoryOpts {
  wakeStatus?: number;
  wakeState?: string;
  unreachable?: boolean;
  noRunId?: boolean;
  runState?: string;
  expireFirstToken?: boolean;
  /** Cody's policy, which this person may change (a number: how a change is answered). Absent: the factory lists no agents. */
  cody?: { policy: Record<string, unknown>; put?: number; puts?: number };
  /** The factory makes a team for each product, once an admin approved it. */
  teams?: TeamsFactory;
  /** Who signs in. */
  who?: string;
  /** The fleet's agents are listed, and Flo has the webhook the installer gives her. */
  flowHook?: boolean;
}

/** Where the factory keeps the secret of Flo's webhook. */
export const FLOW_HOOK_CREDENTIAL = 'WEBHOOK_SIGNING_ACME_FLOW_FLOW_HOOK_SECRET_0123456789ABCDEF';

/** Stand-in for the factory authorization server and API. Records every call; never a real factory. */
export async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const refresh = new Map<string, string>();
  const calls: Call[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  /** While `down`, a start is accepted by the network but gets no answer; the rest of the factory works. `key`: the key that start had. `list`: what the list of runs then holds. */
  const agents: { down: boolean; key?: string; list?: unknown[]; /** The runs as agent-factory lists them, oldest first, for `agent` and `active`. */ rows?: Array<{ agentId: string; state: string } & Record<string, unknown>> } = { down: false };
  /** Flo's webhook: its secret, once stored, and each call that was accepted, by its delivery id. `mute`: accepted, and the answer is lost.
   * `starting`: the run takes longer to start than the portal waits, and the same call is a duplicate without a run id. `fails`: this HTTP status. */
  const hook = { secret: '', store: 201, down: false, mute: false, starting: false, fails: 0, claimed: new Set<string>(), calls: [] as Array<{ status: number; message: string }>, runs: new Map<string, string>(), teams: [] as Array<string | undefined>, projects: [] as Array<string | undefined> };
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/api/v1/auth/register` });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      n += 1;
      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token') ?? '';
        if (!refresh.has(rt)) return json(400, { error: 'invalid_grant' });
        refresh.delete(rt);
        const t = `tok-refreshed-${n}`;
        const r2 = `rt-${n}`;
        tokens.add(t);
        refresh.set(r2, t);
        return json(200, { access_token: t, refresh_token: r2, expires_in: 600 });
      }
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      const t = `tok-${n}`;
      const rt = `rt-${n}`;
      tokens.add(t);
      refresh.set(rt, t);
      return json(200, { access_token: t, refresh_token: rt, expires_in: opts.expireFirstToken ? -100 : 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: opts.who ?? 'user:pat.po', roles: [] });
    }
    if (opts.cody && tokens.has(bearer)) {
      if (url.pathname === '/api/v1/registry/agents') return json(200, ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
      if (url.pathname === '/api/v1/agents/acme-cody/policy') {
        if (req.method === 'GET') return json(200, { ...opts.cody.policy, revision: 'p1:1' });
        opts.cody.puts = (opts.cody.puts ?? 0) + 1;
        if (opts.cody.put) return json(opts.cody.put, { error: 'forbidden' });
        opts.cody.policy = JSON.parse(raw) as Record<string, unknown>;
        return json(200, opts.cody.policy);
      }
    }
    if (opts.flowHook && url.pathname === '/api/v1/hooks/acme-flow' && req.method === 'POST') {
      if (hook.down) return void req.socket.destroy();
      const signed = Boolean(hook.secret) && req.headers['x-factory-signature'] === 'sha256=' + createHmac('sha256', hook.secret).update(raw).digest('hex');
      const id = String(req.headers['x-github-delivery']);
      if (hook.fails) return json(hook.fails, { error: 'unavailable' });
      if (hook.claimed.has(id) && !hook.starting && !hook.runs.has(id)) {
        const runId = `run-hook-${hook.runs.size + 1}`;
        hook.runs.set(id, runId);
        runs.set(runId, { runId, agentId: 'acme-flow', state: 'WORKING' });
      }
      const before = hook.runs.get(id) ?? (hook.claimed.has(id) ? '' : undefined);
      hook.calls.push({ status: !signed ? 401 : before !== undefined ? 200 : 202, message: (JSON.parse(raw) as { message: string }).message });
      const said = JSON.parse(raw) as { teamId?: string; project_id?: string };
      hook.teams.push(said.teamId);
      hook.projects.push(said.project_id);
      if (!signed) return json(401, { error: 'bad_signature' });
      const unaccepted = opts.teams?.hookRefusal(said.teamId);
      if (unaccepted) {
        hook.calls.at(-1)!.status = 403;
        return json(403, { error: unaccepted });
      }
      if (before !== undefined) return json(200, { ok: true, duplicate: true, ...(before ? { runId: before } : {}) });
      hook.claimed.add(id);
      if (hook.starting) return void req.socket.destroy();
      const runId = `run-hook-${hook.runs.size + 1}`;
      hook.runs.set(id, runId);
      if (hook.mute) return void req.socket.destroy();
      runs.set(runId, { runId, agentId: 'acme-flow', state: 'WORKING' });
      return json(202, { runId, state: 'STARTING' });
    }
    if (opts.flowHook && tokens.has(bearer)) {
      if (url.pathname === '/api/v1/registry/agents') return json(200, ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })));
      if (url.pathname === '/api/v1/agents/acme-flow/settings' && req.method === 'GET') return json(200, { agentId: 'acme-flow', settings: { ...opts.teams?.settings.get('acme-flow'), triggers: [{ type: 'webhook', secretRef: 'FLOW_HOOK_SECRET' }] } });
      if (url.pathname === '/api/v1/keymaster/agents/acme-flow/credentials') return json(200, { agentId: 'acme-flow', credentials: [{ name: FLOW_HOOK_CREDENTIAL, status: hook.secret ? 'present' : 'missing' }] });
      if (url.pathname === `/api/v1/keymaster/agents/acme-flow/credentials/${FLOW_HOOK_CREDENTIAL}` && req.method === 'POST') {
        if (hook.store === 201) hook.secret = (JSON.parse(raw) as { value: string }).value;
        return json(hook.store, {});
      }
    }
    if (opts.teams && tokens.has(bearer)) {
      if (opts.teams.slowMs) await new Promise((r) => setTimeout(r, opts.teams!.slowMs));
      const said = opts.teams.handle(req.method ?? '', url.pathname, raw ? JSON.parse(raw) : {}, opts.who ?? 'user:pat.po');
      if (said) return json(...said);
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && agents.down) { agents.key = String(req.headers['idempotency-key']); return void req.socket.destroy(); }
    if (agents.rows && url.pathname === '/api/v1/runs') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const [agent, active] = [url.searchParams.get('agent'), url.searchParams.get('active') === 'true'];
      return json(200, agents.rows.filter((r) => (!agent || r.agentId === agent) && (!active || !['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(r.state))));
    }
    if (agents.list && url.pathname === '/api/v1/runs') return json(200, { runs: agents.list });
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const refused = opts.teams?.refusal(wake[1]!, (JSON.parse(raw) as { teamId?: string }).teamId, opts.who ?? 'user:pat.po');
      if (refused) return json(403, { error: refused });
      if (opts.wakeStatus && opts.wakeStatus !== 202) return json(opts.wakeStatus, { error: 'refused' });
      const runId = `run-${calls.length}`;
      const run = { runId, agentId: wake[1], state: opts.wakeState ?? 'STARTING' };
      runs.set(runId, { ...run, state: opts.runState ?? 'WORKING' });
      return json(202, opts.noRunId ? { agentId: wake[1] } : run);
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, url, calls, runs, agents, hook, tokens, unreachable: Boolean(opts.unreachable) };
}

export const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

/** Signs a person in to the portal through that factory; the answer is the session cookie. */
export async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(`${base}/auth/factory/start?returnTo=%2Fui%2Fproducts`, { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}
