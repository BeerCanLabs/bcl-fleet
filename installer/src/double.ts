// In-process factory double for installer verification. Holds no secrets and talks to no live factory.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { TESSA_DEFINITION } from './tessa-definition.ts';

export interface DoubleAgent {
  id: string;
  name: string;
  soul: string;
  skills: Array<{ id: string; version: string }>;
  models: { tier: string | null; model: string | null };
  policy: Record<string, unknown>;
  wakes: unknown[];
}

export interface FactoryDouble {
  url: string;
  token: string;
  agents: Map<string, DoubleAgent>;
  close: () => Promise<void>;
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

export async function startFactoryDouble(opts: {
  token?: string;
  onWake?: (agent: DoubleAgent, payload: unknown) => Promise<unknown> | unknown;
} = {}): Promise<FactoryDouble> {
  const token = opts.token ?? 'double-session';
  const agents = new Map<string, DoubleAgent>();

  const server = createServer(async (req, res) => {
    try {
      const auth = req.headers.authorization ?? '';
      if (auth !== `Bearer ${token}`) return send(res, 401, { error: 'unauthorized' });
      const url = new URL(req.url ?? '/', 'http://factory.double');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'GET' && url.pathname === '/api/v1/health') return send(res, 200, { ok: true, release: 'double' });
      if (req.method === 'GET' && url.pathname === '/api/v1/whoami') return send(res, 200, { actor: 'local-admin', privileges: ['agents.create', 'policy.set', 'agents.wake', 'models.read'] });
      if (req.method === 'GET' && url.pathname === '/api/v1/authz/check') {
        const privilege = url.searchParams.get('privilege') ?? '';
        const allowed = ['agents.create', 'policy.set', 'agents.wake', 'models.read'].includes(privilege);
        return send(res, 200, { allowed });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/models') {
        return send(res, 200, { models: [] });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/registry/agents') {
        const payload = await body(req) as Record<string, unknown>;
        const id = String(payload.id ?? payload.identity ?? '');
        if (!id) return send(res, 400, { error: 'id required' });
        const existing = agents.get(id);
        const agent: DoubleAgent = existing ?? {
          id,
          name: String(payload.name ?? id),
          soul: String(payload.soul ?? ''),
          skills: [],
          models: { tier: null, model: null },
          policy: {},
          wakes: [],
        };
        agent.name = String(payload.name ?? agent.name);
        agent.soul = String(payload.soul ?? agent.soul);
        agents.set(id, agent);
        return send(res, existing ? 200 : 201, agent);
      }
      if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'registry' && parts[3] === 'agents' && parts[4]) {
        const agent = agents.get(parts[4]);
        if (!agent) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET' && parts.length === 5) return send(res, 200, agent);
      }
      if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'agents' && parts[3]) {
        const agent = agents.get(parts[3]);
        if (!agent) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET' && parts[4] === 'skills') return send(res, 200, { items: agent.skills });
        if (req.method === 'PUT' && parts[4] === 'skills') {
          const payload = await body(req) as { skills?: Array<{ id: string; version: string }> };
          agent.skills = payload.skills ?? [];
          return send(res, 200, { items: agent.skills });
        }
        if (req.method === 'GET' && parts[4] === 'models') return send(res, 200, agent.models);
        if (req.method === 'PUT' && parts[4] === 'models') {
          return send(res, 409, { error: 'qa.model_tier is unset; refusing to assign a model' });
        }
        if (req.method === 'GET' && parts[4] === 'policy') return send(res, 200, agent.policy);
        if (req.method === 'PUT' && parts[4] === 'policy') {
          const policy = await body(req) as Record<string, unknown>;
          const odd = Object.keys((policy.env as object | undefined) ?? {}).find((name) => !name.startsWith('SDLC_'));
          if (odd) return send(res, 400, { error: `env name ${odd} is not allowed: names start with SDLC_` });
          agent.policy = policy;
          return send(res, 200, agent.policy);
        }
        if (req.method === 'POST' && parts[4] === 'wake') {
          const payload = await body(req);
          agent.wakes.push(payload);
          const output = opts.onWake ? await opts.onWake(agent, payload) : { status: 'done', agent: agent.id };
          return send(res, 200, { runId: `run-${agent.wakes.length}`, state: 'DONE', output });
        }
      }
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      send(res, 500, { error: err instanceof Error ? err.message : 'error' });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('factory double failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}`,
    token,
    agents,
    close: () => new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close((err) => (err ? reject(err) : resolve()));
    }),
  };
}

export function tessaCreateBody() {
  return {
    id: TESSA_DEFINITION.identity,
    name: TESSA_DEFINITION.name,
    soul: TESSA_DEFINITION.soul,
  };
}
