// Factory REST client used by install and rename. Tokens stay in memory and are never printed.

export interface FactoryResponse {
  status: number;
  body: unknown;
}

export type FactoryRequest = (method: string, path: string, body?: unknown) => Promise<FactoryResponse>;

export interface FactoryAgent {
  id: string;
  name: string;
}

function originOf(url: string): string {
  const u = new URL(url);
  if (u.username || u.password) throw new Error('the factory URL must not include userinfo');
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol === 'https:') return u.origin;
  if (u.protocol === 'http:' && loopback) return u.origin;
  throw new Error('the factory URL must be https, or http to loopback');
}

export function factoryOrigin(url: string): string {
  return originOf(url);
}

export function createFactoryClient(origin: string, token: string, fetchImpl: typeof fetch = fetch): {
  request: FactoryRequest;
  whoami: () => Promise<{ actor: string; company?: string }>;
  canAdmitAgents: () => Promise<boolean>;
  listAgents: () => Promise<FactoryAgent[]>;
  createAgent: (agent: { id: string; name: string; soul: string }) => Promise<'created' | 'exists'>;
  rename: (id: string, name: string) => Promise<void>;
  registerJuror: (id: string, name: string) => Promise<void>;
} {
  const request: FactoryRequest = async (method, path, body) => {
    const headers: Record<string, string> = { accept: 'application/json', authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetchImpl(`${origin}${path}`, {
      method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = { message: text.slice(0, 200) }; }
    }
    return { status: res.status, body: parsed };
  };

  return {
    request,
    async whoami() {
      const r = await request('GET', '/api/v1/whoami');
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw new Error('sign-in did not yield a factory identity');
      const b = r.body as { actor?: unknown; company?: unknown; org?: unknown };
      if (typeof b.actor !== 'string' || !b.actor) throw new Error('factory whoami returned no actor');
      const company = typeof b.company === 'string' ? b.company : typeof b.org === 'string' ? b.org : undefined;
      return { actor: b.actor, company };
    },
    async canAdmitAgents() {
      const r = await request('GET', '/api/v1/authz/check?privilege=agents.create');
      if (r.status !== 200 || !r.body || typeof r.body !== 'object') return false;
      return (r.body as { allowed?: unknown }).allowed === true;
    },
    async listAgents() {
      const r = await request('GET', '/api/v1/registry/agents');
      const list = Array.isArray(r.body) ? r.body : (r.body && typeof r.body === 'object' && Array.isArray((r.body as { items?: unknown }).items) ? (r.body as { items: unknown[] }).items : null);
      if (r.status !== 200 || !list) throw new Error('could not list factory agents');
      return list.flatMap((a) => {
        if (!a || typeof a !== 'object') return [];
        const row = a as { id?: unknown; name?: unknown };
        return typeof row.id === 'string' && typeof row.name === 'string' ? [{ id: row.id, name: row.name }] : [];
      });
    },
    async createAgent(agent) {
      const r = await request('POST', '/api/v1/agents', {
        id: agent.id,
        name: agent.name,
        soul: agent.soul,
        kind: 'team',
        memory: { archetype: 'purpose-built' },
      });
      if (r.status === 409) return 'exists';
      if (r.status !== 200 && r.status !== 201) throw new Error(`could not register ${agent.id} (HTTP ${r.status})`);
      return 'created';
    },
    async rename(id, name) {
      const r = await request('PUT', `/api/v1/agents/${encodeURIComponent(id)}/name`, { name });
      if (r.status !== 200) throw new Error(`could not set the display name of ${id} (HTTP ${r.status})`);
    },
    async registerJuror(id, name) {
      const r = await request('POST', '/api/v1/registry/subagents', { id, name });
      if (r.status === 409) return;
      if (r.status !== 200 && r.status !== 201) throw new Error(`could not register juror ${id} (HTTP ${r.status})`);
    },
  };
}
