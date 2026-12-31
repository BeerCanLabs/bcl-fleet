// Factory REST client. Every call uses the signed-in person's session. No cloud credentials.

import { actionGaps, actionGrantsPath } from '../../access/action-grants.ts';
import type { CatalogModel, FleetHelper, LiveAgent, LiveApp, LiveState } from './types.ts';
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
  /** Drops what has been read, so the next read asks the factory again. */
  forget?: () => void;
}

/** How long one request may take. A read is short; a write (a skill package upload, an add-on) may take longer. */
export const READ_TIMEOUT_MS = 15_000;
export const WRITE_TIMEOUT_MS = 60_000;
/** How many reads run at once. */
export const PARALLEL_READS = 8;
/** Waits before the second and third try of a read that did not get an answer. */
const RETRY_DELAYS_MS = [250, 1000];
/** Answers that say "ask again": rate limited, or a gateway that could not reach the factory. */
const RETRY_STATUS = new Set([429, 502, 503, 504]);
/** Reads that are polled for a change, so they are never answered from the cache. */
const POLLED = /^\/api\/v1\/(runs|addons)\//;

export interface Timeouts { readMs?: number; writeMs?: number }

export function isTimeout(e: unknown): boolean {
  return e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
}

function noAnswer(method: string, path: string, ms: number): Error {
  const after = method === 'GET' ? '' : '; it may or may not have been applied, so run the command again';
  const e = new Error(`the factory did not answer ${method} ${path} within ${ms / 1000} seconds${after}`);
  e.name = 'TimeoutError';
  return e;
}

/** Rejects when `p` has not settled within `ms`, for transports that cannot be aborted. */
function within<T>(p: Promise<T>, ms: number, method: string, path: string): Promise<T> {
  return new Promise<T>((ok, fail) => {
    const timer = setTimeout(() => fail(noAnswer(method, path, ms)), ms);
    p.then((v) => { clearTimeout(timer); ok(v); }, (e) => { clearTimeout(timer); fail(e); });
  });
}

const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/** Polls a run until it ends or the time is up. */
function runWaiter(request: RequestFn): NonNullable<FactoryTransport['waitRun']> {
  return async (runId, opts) => {
    const deadline = Date.now() + (opts?.timeoutSeconds ?? 0) * 1000;
    for (;;) {
      const r = await request('GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
      if (r.status !== 200) throw new Error(`could not read run ${runId} (HTTP ${r.status})`);
      const run = r.body as Record<string, unknown>;
      const state = String(run.state ?? '');
      if (['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET'].includes(state) || Date.now() >= deadline) return run;
      await sleep(50);
    }
  };
}

/**
 * The transport one command uses. Reads: each path is asked once until something is written, at most
 * PARALLEL_READS at a time, with a time limit, and tried again when no answer came. Writes: sent once, never
 * retried, with a time limit, and everything read before is forgotten.
 */
export function reliableTransport(
  inner: FactoryTransport,
  opts: { timeoutMs?: number; retryDelaysMs?: number[]; waitRun?: FactoryTransport['waitRun'] } = {},
): FactoryTransport {
  const readMs = opts.timeoutMs ?? READ_TIMEOUT_MS;
  const writeMs = opts.timeoutMs ?? WRITE_TIMEOUT_MS;
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  const cache = new Map<string, Promise<FactoryResponse>>();
  let running = 0;
  const waiting: Array<() => void> = [];

  async function inTurn<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= PARALLEL_READS) await new Promise<void>((ok) => waiting.push(ok));
    else running += 1;
    try { return await fn(); } finally {
      // The slot passes straight to the next in line.
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  }

  async function read(path: string): Promise<FactoryResponse> {
    for (let attempt = 0; ; attempt += 1) {
      const last = attempt >= delays.length;
      try {
        const r = await inTurn(() => within(inner.request('GET', path), readMs, 'GET', path));
        if (last || !RETRY_STATUS.has(r.status)) return r;
      } catch (e) {
        if (last) throw isTimeout(e) ? noAnswer('GET', path, readMs) : e;
      }
      await sleep(delays[attempt]!);
    }
  }

  const request: RequestFn = async (method, path, body) => {
    if (method !== 'GET') {
      cache.clear();
      try {
        return await within(inner.request(method, path, body), writeMs, method, path);
      } catch (e) {
        throw isTimeout(e) ? noAnswer(method, path, writeMs) : e;
      } finally {
        // A read that was in flight during the write may hold what was there before it.
        cache.clear();
      }
    }
    if (POLLED.test(path)) return read(path);
    let answer = cache.get(path);
    if (!answer) {
      answer = read(path);
      cache.set(path, answer);
      answer.catch(() => { if (cache.get(path) === answer) cache.delete(path); });
    }
    return answer;
  };

  return { request, waitRun: opts.waitRun ?? runWaiter(request), forget: () => cache.clear() };
}

export function httpTransport(baseUrl: string, token: string, fetchImpl: typeof fetch = fetch, timeouts: Timeouts = {}): FactoryTransport {
  const request: RequestFn = async (method, path, body) => {
    const sent = requestBody(body);
    const ms = method === 'GET' ? timeouts.readMs ?? READ_TIMEOUT_MS : timeouts.writeMs ?? WRITE_TIMEOUT_MS;
    const res = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...sent.headers },
      ...(sent.body !== undefined ? { body: sent.body } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(ms),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep */ }
    return { status: res.status, body: parsed };
  };
  return { request, waitRun: runWaiter(request) };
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
  // A factory that could not answer has not refused: say that, instead of "you may not".
  if (r.status === 429 || r.status >= 500) throw new Error(`could not check ${privilege} (HTTP ${r.status}); run the command again`);
  if (r.status !== 200) return { allowed: false };
  const b = rec(r.body);
  return { allowed: b.allowed === true, requiredRole: typeof b.requiredRole === 'string' ? b.requiredRole : undefined };
}

/** Admit-agents preflight: the signed-in person must be allowed to create agents. */
export async function checkAdmitAgents(t: FactoryTransport): Promise<{ actor: string; allowed: boolean; missing: string[] }> {
  const who = await whoami(t);
  const needed = ['agents.create', 'policy.set', 'agents.wake', 'models.read'];
  const checks = await Promise.all(needed.map((privilege) => authzCheck(t, privilege)));
  const missing = needed.filter((_, i) => !checks[i]!.allowed);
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
  const [pol, models, skills, soul, grants] = await Promise.all([
    t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/policy?include=revision`),
    t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/models`),
    t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/skills`),
    readSoul(t, id, recordBody),
    t.request('GET', actionGrantsPath(id)),
  ]);
  // 404: a factory without approved actions, where nothing waits.
  const gaps = grants.status === 200 ? actionGaps(grants.body) ?? grants.status : grants.status === 404 ? undefined : grants.status;
  const agent: LiveAgent = {
    record: { id, name: typeof recordBody.name === 'string' ? recordBody.name : undefined, ...(soul !== undefined ? { soul } : {}) },
    policy: pol.status === 200 ? rec(pol.body) : {},
    // A policy that could not be read is not an empty policy, and must not be written over.
    ...(pol.status !== 200 && pol.status !== 404 ? { policyUnread: pol.status } : {}),
    models: models.status === 200 ? rec(models.body) as LiveAgent['models'] : undefined,
    // A real factory answers { agentId, adopted, requests, revoked, available }; the local fake answers { items }.
    skills: (Array.isArray(rec(skills.body).adopted) ? (rec(skills.body).adopted as unknown[]) : listOf(skills.body))
      .map((s) => ({ id: String(rec(s).id ?? rec(s).skillId ?? ''), version: String(rec(s).version ?? '') })).filter((s) => s.id),
    ...(gaps !== undefined ? { actionGaps: gaps } : {}),
    ...(declaredSecretsOf(recordBody) ? { declaredSecrets: declaredSecretsOf(recordBody) } : {}),
  };
  return { agent, absent: false };
}

/** The agent's soul text: from its record, else from its settings; undefined when the factory reports neither. */
async function readSoul(t: FactoryTransport, id: string, record: Record<string, unknown>): Promise<string | undefined> {
  if (typeof record.soul === 'string') return record.soul;
  const r = await t.request('GET', `/api/v1/agents/${encodeURIComponent(id)}/settings`);
  const soul = r.status === 200 ? rec(rec(r.body).settings).soul : undefined;
  return typeof soul === 'string' ? soul : undefined;
}

type AppRead = { app?: LiveApp; unconfirmed?: string; agentAbsent?: boolean };

async function requestApp(t: FactoryTransport, id: string): Promise<FactoryResponse | undefined> {
  try {
    return await t.request('GET', `/api/v1/keymaster/agents/${encodeURIComponent(id)}/github-app/installations`);
  } catch {
    return undefined;
  }
}

function readApp(r: FactoryResponse | undefined, agentFound: boolean, agentAbsent = false): AppRead {
  if (!r) return { unconfirmed: 'the factory did not answer' };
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

/** A helper's record, or undefined when the factory did not give one with a prompt. */
export async function readHelper(t: FactoryTransport, id: string): Promise<FleetHelper | undefined> {
  const r = await t.request('GET', `/api/v1/registry/subagents/${encodeURIComponent(id)}`);
  const h = rec(r.body);
  if (r.status !== 200 || typeof h.prompt !== 'string') return undefined;
  return { id, name: String(h.name ?? id), prompt: h.prompt, ...(typeof h.description === 'string' ? { description: h.description } : {}), ...(h.egress != null ? { egress: h.egress } : {}) };
}

/** `helperIds`: the fleet's own helpers, whose text is read too when the factory lists them. */
export async function readLive(t: FactoryTransport, agentIds: string[], helperIds: string[] = []): Promise<{ live: LiveState; catalog: CatalogModel[] }> {
  const [catalog, reads, helpersR, systemsR] = await Promise.all([
    listModels(t),
    Promise.all(agentIds.map(async (id) => {
      const [presence, app, creds] = await Promise.all([readAgentPresence(t, id), requestApp(t, id), readCredentials(t, id)]);
      return { id, ...presence, appRead: readApp(app, Boolean(presence.agent), presence.absent), creds };
    })),
    t.request('GET', '/api/v1/registry/subagents'),
    t.request('GET', '/api/v1/systems'),
  ]);
  const agents: LiveState['agents'] = {};
  const apps: LiveState['apps'] = {};
  const secrets: LiveState['secrets'] = {};
  const credentialsListed: NonNullable<LiveState['credentialsListed']> = {};
  const appReadsUnconfirmed: Record<string, string> = {};
  const appReadsAgentAbsent: Record<string, true> = {};
  for (const { id, agent, appRead, creds } of reads) {
    if (agent) agents[id] = agent;
    const app = appRead.app;
    if (app) apps[id] = app;
    if (appRead.unconfirmed) appReadsUnconfirmed[id] = appRead.unconfirmed;
    if (appRead.agentAbsent) appReadsAgentAbsent[id] = true;
    secrets[id] = [...creds.present];
    credentialsListed[id] = creds.listed;
    // The factory lists only declared credentials, and GitHub App secrets are not declared, so a configured
    // GitHub App (its slug is stored with the id and private key) counts its id and private key as present.
    if (app) {
      const n = factoryGithubAppSecretNames(id);
      for (const name of [n.id, n.privateKey]) if (!secrets[id]!.includes(name)) secrets[id]!.push(name);
    }
  }
  const helpers = helpersR.status === 200 ? listOf(helpersR.body).map((h) => String(rec(h).id ?? h)).filter(Boolean) : [];
  const helperRecords: Record<string, FleetHelper> = {};
  const helpersUnread: string[] = [];
  for (const id of helperIds.filter((h) => helpers.includes(h))) {
    const found = await readHelper(t, id);
    if (found) helperRecords[id] = found;
    else helpersUnread.push(id);
  }
  const listed = systemsR.status === 200 ? rec(systemsR.body).systems : undefined;
  const systems = Array.isArray(listed) ? listed.map(rec).filter((s) => s.status === 'approved' || s.approvedVersion != null).map((s) => String(s.id)) : undefined;
  return { live: { agents, helpers, helperRecords, helpersUnread, ...(systems ? { systems } : {}), apps, secrets, appReadsUnconfirmed, appReadsAgentAbsent, credentialsListed }, catalog };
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
