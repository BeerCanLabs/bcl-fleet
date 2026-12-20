// Factory REST client for the Tessa install path. Session stays in memory.

export type FactoryResponse = { status: number; body: unknown };
export type RequestFn = (method: string, path: string, body?: unknown) => Promise<FactoryResponse>;

export interface FactoryTransport {
  request: RequestFn;
}

export function httpTransport(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch): FactoryTransport {
  const request: RequestFn = async (method, path, body) => {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    return { status: res.status, body: parsed };
  };
  return { request };
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

export async function whoami(t: FactoryTransport): Promise<{ actor: string }> {
  const r = await t.request('GET', '/api/v1/whoami');
  if (r.status !== 200) throw new Error(`whoami failed (HTTP ${r.status})`);
  return { actor: String(rec(r.body).actor ?? '') };
}

export async function authzCheck(t: FactoryTransport, privilege: string): Promise<boolean> {
  const r = await t.request('GET', `/api/v1/authz/check?privilege=${encodeURIComponent(privilege)}`);
  return r.status === 200 && rec(r.body).allowed === true;
}

export async function readAgent(t: FactoryTransport, id: string): Promise<Record<string, unknown> | undefined> {
  const r = await t.request('GET', `/api/v1/registry/agents/${encodeURIComponent(id)}`);
  if (r.status === 404) return undefined;
  if (r.status !== 200) throw new Error(`could not read agent ${id} (HTTP ${r.status})`);
  return rec(r.body);
}
