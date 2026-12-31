// A stand-in for the part of a factory between an agent's run and an add-on: it checks the run token and the agent's
// grant, takes credentials off the request, adds a signed statement of which agent is calling, and passes it on.

import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgentAssertions, ASSERTION_HEADER, installedFleetAgents } from '../src/agent-assertion.ts';

const b64 = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
export const ISSUER = 'https://factory.example';
export const AUDIENCE = 'addon:fleet';
const REMOVED = /^(authorization|x-api-key|cookie|x-forwarded-.*|x-factory-.*|host|connection|content-length|transfer-encoding|expect)$/;

export interface Key { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> }
export function newKey(kid = `key-${randomUUID()}`): Key {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'ES256' } };
}

/** A statement as the factory signs it. `head` and `claims` replace parts of it, to make a wrong one. */
export function assertion(key: Key, sub: string, change: { head?: Record<string, unknown>; claims?: Record<string, unknown>; now?: number } = {}): string {
  const iat = Math.floor((change.now ?? Date.now()) / 1000);
  const head = { alg: 'ES256', typ: 'factory-addon-agent+jwt', kid: key.kid, ...change.head };
  const claims = { iss: ISSUER, aud: AUDIENCE, sub, run_id: 'run-1', jti: randomUUID(), iat, exp: iat + 60, ...change.claims };
  const data = `${b64(head)}.${b64(claims)}`;
  return `${data}.${sign('sha256', Buffer.from(data), { key: key.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

export type Grants = Record<string, Array<{ method: string; path: string }>>;

export async function factoryGateway(opts: { grants?: Grants } = {}) {
  const key = newKey();
  const state = {
    key, keys: [key.jwk] as Array<Record<string, unknown>>, keysStatus: 200, keyReads: 0,
    /** Where the portal answers, base path included. */
    portal: '', runs: new Map<string, string>(), runIds: new Map<string, string>(), grants: opts.grants,
    /** Answers every agent call with this instead of passing it on. */
    refuse: undefined as { status: number; error: string } | undefined,
    calls: [] as string[],
  };
  const read = async (req: IncomingMessage) => { const all: Buffer[] = []; for await (const c of req) all.push(c as Buffer); return Buffer.concat(all); };
  const server = createServer(async (req, res) => {
    const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/jwks') { state.keyReads++; return answer(state.keysStatus, { keys: state.keys }); }
    const prefix = '/egress/addons/fleet';
    if (!req.url?.startsWith(prefix + '/')) return answer(404, { error: 'not_found' });
    const path = req.url.slice(prefix.length);
    const body = await read(req);
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
    const [agent, runId] = [state.runs.get(token), state.runIds.get(token)];
    if (!agent) return answer(401, { error: 'invalid_run_token' });
    state.calls.push(`${agent} ${req.method} ${path}`);
    if (state.refuse) return answer(state.refuse.status, { error: state.refuse.error });
    const parts = path.split('/');
    const granted = !state.grants || (state.grants[agent] ?? []).some((g) => {
      const want = g.path.split('/');
      return g.method === req.method && want.length === parts.length && want.every((w, i) => /^\{.+\}$/.test(w) || w === parts[i]);
    });
    if (!granted) return answer(403, { error: 'addon_action_not_granted' });
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !REMOVED.test(k))) as Record<string, string>;
    try {
      const r = await fetch(state.portal + path, { method: req.method, headers: { ...headers, [ASSERTION_HEADER]: assertion(state.key, agent, runId ? { claims: { run_id: runId } } : {}) }, redirect: 'manual', ...(body.length ? { body } : {}) });
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch { answer(502, { error: 'upstream_unreachable' }); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    state, url, close: () => { server.closeAllConnections(); server.close(); },
    assertions: (now?: () => number) => new AgentAssertions({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${url}/jwks`, agents: installedFleetAgents({ PORTAL_FLEET_COMPANY: 'acme' }), now }),
    /** What the factory puts in an agent's run. */
    run(agent: string, runId?: string) {
      const token = `run-${randomUUID()}`;
      state.runs.set(token, agent);
      if (runId) state.runIds.set(token, runId);
      return { FACTORY_RUN_TOKEN: token, FACTORY_GATEKEEPER_EGRESS_URL: `${url}/egress`, FACTORY_ADDON_FLEET_URL: `${url}/egress/addons/fleet` };
    },
  };
}
