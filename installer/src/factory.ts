// Factory REST client. Every call uses the signed-in person's session. No cloud credentials.

import type { CatalogModel, LiveAgent, LiveApp, LiveState } from './types.ts';
import { factoryGithubAppSecretNames } from './cloud.ts';

export type FactoryResponse = { status: number; body: unknown };
/** A body that is a Uint8Array (a skill package) is sent as application/gzip; any other body is sent as JSON. */
export type RequestFn = (method: string, path: string, body?: unknown) => Promise<FactoryResponse>;

/** Fetch headers and body for a factory request body (JSON, or a gzipped skill package). */
export function requestBody(body: unknown): { headers: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> } {
  if (body === undefined) return { headers: {} };
  if (body instanceof Uint8Array) return { headers: { 'content-type': 'application/gzip' }, body: new Uint8Array(body) };
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

export interface FactoryTransport {
  request: RequestFn;
  waitRun?: (runId: string, opts?: { timeoutSeconds?: number }) => Promise<Record<string, unknown>>;
}

export function httpTransport(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch): FactoryTransport {
  const request: RequestFn = async (method, path, body) => {
    const sent = requestBody(body);
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...sent.headers },
      ...(sent.body !== undefined ? { body: sent.body } : {}),
      redirect: 'manual',
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep */ }
    return { status: res.status, body: parsed };
  };
  return {
    request,
    waitRun: async (runId, opts) => {
      const timeout = (opts?.timeoutSeconds ?? 0) * 1000;
      const deadline = Date.now() + timeout;
      for (;;) {
        const r = await request('GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
        if (r.status !== 200) throw new Error(`could not read run ${runId} (HTTP ${r.status})`);
        const run = r.body as Record<string, unknown>;
        const state = String(run.state ?? '');
        if (['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET'].includes(state) || Date.now() >= deadline) return run;
        await new Promise((ok) => setTimeout(ok, 50));
      }
    },
  };
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function listOf(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const o = rec(body);
  if (Array.isArray(o.items)) return o.items;
  if (Array.isArray(o.agents)) return o.agents;
  if (Array.isArray(o.models)) return o.models;
  return [];
}

export async function whoami(t: FactoryTransport): Promise<{ actor: string; privileges: string[]; company?: string }> {
  const r = await t.request('GET', '/api/v1/whoami');
  if (r.status !== 200) throw new Error(`whoami failed (HTTP ${r.status})`);
  const b = rec(r.body);
  const actor = String(b.actor ?? b.principal ?? '');
  const priv = b.privileges;
  const privileges = Array.isArray(priv) ? priv.map(String)
    : priv && typeof priv === 'object' ? Object.values(priv as Record<string, unknown>).flatMap((v) => Array.isArray(v) ? v.map(String) : [])
    : [];
  const company = typeof b.company === 'string' ? b.company : typeof b.org === 'string' ? b.org : undefined;
  return { actor, privileges, ...(company ? { company } : {}) };
}

export async function authzCheck(t: FactoryTransport, privilege: string, agentId?: string): Promise<{ allowed: boolean; requiredRole?: string }> {
  const q = new URLSearchParams({ privilege });
  if (agentId) q.set('agentId', agentId);
  const r = await t.request('GET', `/api/v1/authz/check?${q}`);
  if (r.status !== 200) return { allowed: false };
  const b = rec(r.body);
  return { allowed: b.allowed === true, requiredRole: typeof b.requiredRole === 'string' ? b.requiredRole : undefined };
}

/** Admit-agents preflight: the signed-in person must be allowed to create agents. */
export async function checkAdmitAgents(t: FactoryTransport): Promise<{ actor: string; allowed: boolean; missing: string[] }> {
  const who = await whoami(t);
  const needed = ['agents.create', 'policy.set', 'agents.wake', 'models.read'];
  const missing: string[] = [];
  for (const privilege of needed) {
    const c = await authzCheck(t, privilege);
    if (!c.allowed) missing.push(privilege);
  }
  return { actor: who.actor, allowed: missing.length === 0, missing };
}

export async function listModels(t: FactoryTransport): Promise<CatalogModel[]> {
  return (await readCatalog(t)).models;
}

/** The offered catalog plus the factory default model (M2), when the factory reports one. */
export async function readCatalog(t: FactoryTransport): Promise<{ models: CatalogModel[]; defaultModel?: string }> {
  const r = await t.request('GET', '/api/v1/models');
  if (r.status !== 200) throw new Error(`could not read the model catalog (HTTP ${r.status})`);
  const d = rec(r.body).default;
  const models = listOf(r.body).map((m) => {
    const o = rec(m);
    return {
      // The catalog name, which agents are pinned to and the factory's model calls resolve; the provider id only when
      // an entry has no name. An agent pinned to a provider id cannot call its model (agent-factory #1387).
      id: String(o.name ?? o.id ?? ''),
      tier: o.tier as CatalogModel['tier'],
      approved: o.approved as boolean | undefined,
      blocked: o.blocked as boolean | undefined,
      price: rec(o.price) as CatalogModel['price'],
    };
  }).filter((m) => m.id);
  return { models, ...(typeof d === 'string' && d ? { defaultModel: d } : {}) };
}

export async function listChatSurfaces(t: FactoryTransport, fallback: string[]): Promise<string[]> {
  const r = await t.request('GET', '/api/v1/connections');
  if (r.status !== 200) return fallback;
  const ids = listOf(r.body).map((x) => String(rec(x).provider ?? rec(x).id ?? rec(x).name ?? '')).filter(Boolean);
  return ids.length ? ids : fallback;
}

async function readAgent(t: FactoryTransport, id: string): Promise<LiveAgent | undefined> {
  return (await readAgentPresence(t, id)).agent;
}

/**
 * The agent, and whether the factory answered that it is not there (its record answered 404, or the agent list was
 * read and does not include it). When neither read answered, the agent is not known to be missing.
 */
/**
 * The secrets an agent's registry record declares (requires, ungated, gated), or undefined when the record lists none
 * of those fields (a factory that does not report them).
 */
function declaredSecretsOf(record: Record<string, unknown>): string[] | undefined {
  const lists = [record.requires, record.ungated, record.gated].filter(Array.isArray) as unknown[][];
  if (!lists.length) return undefined;
  return [...new Set(lists.flat().filter((x): x is string => typeof x === 'string'))];
}

async function readAgentPresence(t: FactoryTransport, id: string): Promise<{ agent?: LiveAgent; absent: boolean }> {
  const recR = await t.request('GET', `/api/v1/registry/agents/${encodeURIComponent(id)}`);
  if (recR.status === 404) return { absent: true };
  if (recR.status !== 200) {
    const list = await t.request('GET', '/api/v1/agents');
    const found = listOf(list.body).map(rec).find((a) => a.id === id);
    if (!found) return { absent: list.status === 200 };
  }
  const recordBody = recR.status === 200 ? rec(recR.body) : { id };
  const pol = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`);
  const models = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/models`);
  const skills = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/skills`);
  const agent: LiveAgent = {
    record: { id, name: typeof recordBody.name === 'string' ? recordBody.name : undefined, soul: typeof recordBody.soul === 'string' ? recordBody.soul : undefined },
    policy: pol.status === 200 ? rec(pol.body) : {},
    models: models.status === 200 ? rec(models.body) as LiveAgent['models'] : undefined,
    // A real factory answers { agentId, adopted, requests, revoked, available }; the local fake answers { items }.
    skills: (Array.isArray(rec(skills.body).adopted) ? (rec(skills.body).adopted as unknown[]) : listOf(skills.body))
      .map((s) => ({ id: String(rec(s).id ?? rec(s).skillId ?? ''), version: String(rec(s).version ?? '') })).filter((s) => s.id),
    ...(declaredSecretsOf(recordBody) ? { declaredSecrets: declaredSecretsOf(recordBody) } : {}),
  };
  return { agent, absent: false };
}

type AppRead = { app?: LiveApp; unconfirmed?: string; agentAbsent?: boolean };

async function readApp(t: FactoryTransport, id: string, agentFound: boolean, agentAbsent = false): Promise<AppRead> {
  let r: Awaited<ReturnType<FactoryTransport['request']>>;
  try {
    r = await t.request('GET', `/api/v1/keymaster/agents/${encodeURIComponent(id)}/github-app/installations`);
  } catch {
    return { unconfirmed: 'the factory did not answer' };
  }
  // A refused or failed read does not say the app is missing (docs/it/install-path.md, "A GitHub App read the
  // factory refuses or cannot answer"). A 404 is no app only when the agent was found on the factory.
  if (r.status === 404) return agentFound ? {} : { unconfirmed: 'HTTP 404, and the agent was not found on the factory', ...(agentAbsent ? { agentAbsent: true } : {}) };
  if (r.status !== 200) {
    return { unconfirmed: `HTTP ${r.status}${r.status === 401 || r.status === 403 ? ', refused' : ''}` };
  }
  const b = rec(r.body);
  // The factory answers { agentId, configured, owners: [{ org, installed, repositories, permissions }] }.
  if (Array.isArray(b.owners) || typeof b.configured === 'boolean') {
    if (b.configured !== true) return {};
    const repos: string[] = [];
    let permissions: Record<string, string> = {};
    const installationPermissions: Array<Record<string, string> | undefined> = [];
    for (const o of (Array.isArray(b.owners) ? b.owners : []) as unknown[]) {
      const owner = rec(o);
      if (owner.installed === false) continue;
      for (const x of Array.isArray(owner.repositories) ? owner.repositories : []) {
        const name = typeof x === 'string' ? x : String(rec(x).full_name ?? rec(x).name ?? '');
        if (name && !repos.includes(name)) repos.push(name);
      }
      const reported = Boolean(owner.permissions) && typeof owner.permissions === 'object' && !Array.isArray(owner.permissions);
      installationPermissions.push(reported ? rec(owner.permissions) as Record<string, string> : undefined);
      if (!Object.keys(permissions).length && owner.permissions && typeof owner.permissions === 'object') {
        permissions = rec(owner.permissions) as Record<string, string>;
      }
    }
    // The app's own permissions, when the factory reports them at the top level instead of under each owner.
    if (installationPermissions.every((x) => x === undefined) && b.permissions && typeof b.permissions === 'object' && !Array.isArray(b.permissions)) {
      return { app: { installedRepos: repos, permissions, installationPermissions: [rec(b.permissions) as Record<string, string>] } };
    }
    return { app: { installedRepos: repos, permissions, installationPermissions } };
  }
  const repos = listOf(b.repositories ?? b.installedRepos ?? b.items).map((x) => typeof x === 'string' ? x : String(rec(x).full_name ?? rec(x).name ?? '')).filter(Boolean);
  const permissions = rec(b.permissions) as Record<string, string>;
  const legacyReported = Boolean(b.permissions) && typeof b.permissions === 'object' && !Array.isArray(b.permissions);
  return { app: { installedRepos: repos, permissions, installationPermissions: legacyReported ? [permissions] : [] } };
}

async function readSecrets(t: FactoryTransport, id: string): Promise<string[]> {
  return (await readCredentials(t, id)).present;
}

/** Present credential names, and every credential name the list holds with its status (ok: false when the read failed). */
async function readCredentials(t: FactoryTransport, id: string): Promise<{ present: string[]; listed: { ok: boolean; entries: Array<{ name: string; status?: string }> } }> {
  let r: Awaited<ReturnType<FactoryTransport['request']>>;
  try {
    r = await t.request('GET', `/api/v1/keymaster/agents/${encodeURIComponent(id)}/credentials`);
  } catch {
    return { present: [], listed: { ok: false, entries: [] } };
  }
  if (r.status !== 200) return { present: [], listed: { ok: false, entries: [] } };
  // The factory answers { agentId, summary, credentials: [...] }; each entry has a status.
  const body = rec(r.body);
  const list = Array.isArray(body.credentials) ? body.credentials : listOf(r.body);
  const entries = list.map((x) => ({ name: String(rec(x).name ?? rec(x).id ?? x), ...(typeof rec(x).status === 'string' ? { status: rec(x).status as string } : {}) })).filter((e) => e.name);
  const present = list
    .filter((x) => {
      if (typeof x === 'string') return true;
      const o = rec(x);
      if (typeof o.status === 'string') return o.status === 'present';
      if (typeof o.present === 'boolean') return o.present;
      return true;
    })
    .map((x) => String(rec(x).name ?? rec(x).id ?? x)).filter(Boolean);
  return { present, listed: { ok: true, entries } };
}

export async function readLive(t: FactoryTransport, agentIds: string[]): Promise<{ live: LiveState; catalog: CatalogModel[] }> {
  const catalog = await listModels(t);
  const agents: LiveState['agents'] = {};
  const apps: LiveState['apps'] = {};
  const secrets: LiveState['secrets'] = {};
  const credentialsListed: NonNullable<LiveState['credentialsListed']> = {};
  const appReadsUnconfirmed: Record<string, string> = {};
  const appReadsAgentAbsent: Record<string, true> = {};
  for (const id of agentIds) {
    const { agent, absent } = await readAgentPresence(t, id);
    if (agent) agents[id] = agent;
    const read = await readApp(t, id, Boolean(agent), absent);
    const app = read.app;
    if (app) apps[id] = app;
    if (read.unconfirmed) appReadsUnconfirmed[id] = read.unconfirmed;
    if (read.agentAbsent) appReadsAgentAbsent[id] = true;
    const creds = await readCredentials(t, id);
    secrets[id] = creds.present;
    credentialsListed[id] = creds.listed;
    // The factory lists only declared credentials, and GitHub App secrets are not declared, so a configured
    // GitHub App (its slug is stored with the id and private key) counts its id and private key as present.
    if (app) {
      const n = factoryGithubAppSecretNames(id);
      for (const name of [n.id, n.privateKey]) if (!secrets[id]!.includes(name)) secrets[id]!.push(name);
    }
  }
  const helpersR = await t.request('GET', '/api/v1/registry/subagents');
  const helpers = helpersR.status === 200 ? listOf(helpersR.body).map((h) => String(rec(h).id ?? h)).filter(Boolean) : [];
  return { live: { agents, helpers, apps, secrets, appReadsUnconfirmed, appReadsAgentAbsent, credentialsListed }, catalog };
}

export async function factoryRelease(t: FactoryTransport): Promise<string | undefined> {
  const r = await t.request('GET', '/api/v1/health');
  if (r.status !== 200) return undefined;
  const b = rec(r.body);
  const v = b.release ?? b.version;
  return typeof v === 'string' ? v : undefined;
}

export function envBudget(entries: Array<{ name: string; value: string }>, max = 6000) {
  const used = entries.reduce((n, e) => n + Buffer.byteLength(e.name) + Buffer.byteLength(e.value), 0);
  return { serializedEntriesBytes: used, maxEnvSerializedBytes: max, overBudget: used > max };
}
