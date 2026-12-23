// Start Flow in the factory for a saved product or for the owner's "go" on an approved map
// (docs/flow-handoff.md, #105, #29). The portal wakes Flow with the signed-in person's own factory
// authorization. It never creates repos or boards, never stores a token on a record, and never does Flow's work.

import type { FlowRunRecord, InMemoryProductRegistry, Product } from '../registry/product.ts';
import type { FactoryGrant, SessionStore } from '../session.ts';
import type { FlowRunner, FlowRunAuthorization, MapHandoffInput, StartFlowRunInput } from './flow-run.ts';
import { FlowRunError } from './flow-run.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { ambiguousMessage, pickInstalledAgent } from './installed-agent.ts';

/** Reads the approved map revision the owner approved, to hand to Flow. */
export type MapDataReader = (productId: string, mapId: string, revision: number) => unknown;

export interface FactoryFlowOptions {
  factoryUrl: string;
  flowAgentId: string;
  registry: InMemoryProductRegistry;
  sessions: SessionStore;
  mapData?: MapDataReader;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Flow on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
}

/** Flow's agent id on the factory: explicit, else <company>-flow with the installer's company rule. */
export function flowAgentIdFromEnv(env: Record<string, string | undefined>, factoryUrl: string): string {
  const explicit = env.PORTAL_FLOW_AGENT_ID?.trim();
  if (explicit) return explicit;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (company && COMPANY_SLUG.test(company)) return `${company}-flow`;
  return `${companyFromHost(new URL(factoryUrl).host)}-flow`;
}

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

function productContext(p: Product): Record<string, unknown> {
  return {
    id: p.productId,
    name: p.name,
    ...(p.kind ? { kind: p.kind } : {}),
    ...(p.purpose ? { purpose: p.purpose } : {}),
    repos: p.repos ?? [],
    ...(p.board ? { board: p.board } : {}),
  };
}

const END_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

/** Map a factory run record onto the portal's Flow run record. */
export function applyRunState(current: FlowRunRecord, run: Record<string, unknown>, flow: string): FlowRunRecord {
  const state = String(run.state ?? '');
  const id = current.runId;
  const base = { ...current };
  delete base.failure;
  delete base.result;
  if (state === 'DONE') {
    const result = run.result;
    const text = typeof result === 'string' ? result : result && typeof result === 'object' ? JSON.stringify(result) : '';
    return { ...base, state: 'succeeded', progress: `Flow's run ${id} in the factory finished.`, ...(text ? { result: text.slice(0, 2000) } : {}) };
  }
  if (END_FAILED.has(state)) {
    const err = typeof run.error === 'string' && run.error ? run.error : state;
    return { ...base, state: 'failed', progress: `Flow's run ${id} in the factory ended ${state}.`, failure: err.slice(0, 500) };
  }
  if (state === 'QUEUED') return { ...base, state: 'queued', progress: `Flow is queued in the factory (run ${id}).` };
  if (state.startsWith('BLOCKED')) return { ...base, state: 'running', progress: `Flow's run ${id} in the factory is ${state}.` };
  if (state) return { ...base, state: 'running', progress: `Flow is running in the factory (run ${id}, ${state}) on ${flow}.` };
  return current;
}

export class FactoryFlowRunner implements FlowRunner {
  readonly kind = 'factory';
  readonly flowAgentId: string;
  private readonly apiOrigin: string;
  private readonly o: FactoryFlowOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly findInstalled: boolean;

  constructor(opts: FactoryFlowOptions) {
    this.findInstalled = opts.findInstalled ?? true;
    this.o = opts;
    this.flowAgentId = opts.flowAgentId;
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
  }

  private grantFor(auth: FlowRunAuthorization): { session: ReturnType<SessionStore['get']>; grant?: FactoryGrant } {
    const session = this.o.sessions.get(auth.sessionId);
    return { session, grant: session?.factoryGrant };
  }

  private async refresh(sessionId: string, grant: FactoryGrant): Promise<FactoryGrant | null> {
    if (!grant.refreshToken) return null;
    try {
      const res = await this.fetchImpl(grant.tokenEndpoint, {
        method: 'POST',
        redirect: 'manual', // never follow a redirect with a refresh token
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: grant.refreshToken,
          client_id: grant.clientId,
          resource: grant.resource,
        }).toString(),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
      const b = rec(await res.json().catch(() => null));
      if (res.status !== 200 || typeof b.access_token !== 'string') return null;
      const next: FactoryGrant = {
        ...grant,
        accessToken: b.access_token,
        ...(typeof b.refresh_token === 'string' ? { refreshToken: b.refresh_token } : {}),
        ...(typeof b.expires_in === 'number' ? { expiresAt: this.now() + b.expires_in * 1000 } : {}),
      };
      const s = this.o.sessions.get(sessionId);
      if (s) s.factoryGrant = next;
      return next;
    } catch {
      return null;
    }
  }

  /** Call the factory API as the person. Returns null when the factory cannot be reached. */
  private async call(sessionId: string, grant: FactoryGrant, method: string, path: string, body?: unknown):
    Promise<{ status: number; body: unknown } | null> {
    let g = grant;
    if (g.expiresAt && g.expiresAt <= this.now() + 5_000) g = (await this.refresh(sessionId, g)) ?? g;
    const send = async (token: string) => this.fetchImpl(this.apiOrigin + path, {
      method,
      headers: { authorization: 'Bearer ' + token, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 15_000),
    });
    try {
      let res = await send(g.accessToken);
      if (res.status === 401 && g.refreshToken) {
        const next = await this.refresh(sessionId, g);
        if (next) res = await send(next.accessToken);
      }
      const text = await res.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
      return { status: res.status, body: parsed };
    } catch {
      return null;
    }
  }

  private failure(startedBy: string, progress: string, failure: string, runId = ''): FlowRunRecord {
    return { runId, state: 'failed', progress, failure, startedBy };
  }

  private async wake(auth: FlowRunAuthorization, input: Record<string, unknown>, what: 'start' | 'go'): Promise<FlowRunRecord> {
    const by = auth.principal;
    let flow = this.flowAgentId;
    const again = what === 'go' ? 'tell Flow to go' : 'save the product again';
    if (!auth.principal || !auth.sessionId)
      throw new FlowRunError('Starting a Flow run needs the signed-in person\'s factory authorization.');
    assertNoSecrets(input);
    let { grant } = this.grantFor(auth);
    if (!grant) {
      return this.failure(by, 'Flow was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`);
    }
    if (this.findInstalled) {
      const list = await this.call(auth.sessionId, grant, 'GET', '/api/v1/registry/agents');
      const pick = pickInstalledAgent('flow', flow, list);
      if (pick.kind === 'ambiguous') {
        return this.failure(by, 'Flow was not started.', ambiguousMessage('flow', flow, pick.candidates));
      }
      flow = pick.id;
      // The list read may have refreshed an expired token; use the grant as it is now.
      grant = this.grantFor(auth).grant ?? grant;
    }
    const res = await this.call(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(flow)}/wake`, { input });
    if (!res) {
      return this.failure(by, 'Flow was not started.',
        `The factory could not be reached, so Flow was not started. ${what === 'go' ? 'Tell Flow to go again' : 'Save again'} when it is back.`);
    }
    const b = rec(res.body);
    if (res.status === 200 || res.status === 202) {
      const runId = typeof b.runId === 'string' ? b.runId : '';
      if (!runId) return this.failure(by, 'Flow was not started.', 'The factory accepted the start but returned no run id.');
      const state = String(b.state ?? '');
      const started: FlowRunRecord = state === 'QUEUED'
        ? { runId, state: 'queued', progress: `Flow is queued in the factory (run ${runId}).`, startedBy: by }
        : { runId, state: 'running', progress: `Flow started in the factory (run ${runId}).`, startedBy: by };
      return END_FAILED.has(state) || state === 'DONE' ? applyRunState(started, b, flow) : started;
    }
    if (res.status === 412 && typeof b.runId === 'string') {
      return this.failure(by, 'Flow could not start.', 'Flow cannot start: a required secret is not bound on the factory.', b.runId);
    }
    const reasons: Record<number, string> = {
      401: `Your factory sign-in has expired. Sign in again, then ${again}.`,
      403: `The factory refused: you are not allowed to start Flow (${flow}).`,
      404: `Flow (${flow}) is not installed on the factory.`,
      409: `Flow (${flow}) is paused or isolated on the factory.`,
      402: "The factory refused: Flow's budget is exceeded.",
      412: 'Flow cannot start: a required secret is not bound on the factory.',
    };
    return this.failure(by, 'Flow could not start.', reasons[res.status] ?? `The factory could not start Flow (HTTP ${res.status}).`);
  }

  async start(input: StartFlowRunInput): Promise<FlowRunRecord> {
    const p = input.product;
    const payload = {
      event: { type: 'product-saved', product: p.productId },
      source: 'product-portal',
      savedBy: input.authorization.principal,
      product: { ...productContext(p), techLead: p.techLead, pm: p.pm },
      // docs/guided-setup.md: a brand-new product is onboarded with the fleet configuration saved in the chat.
      ...(p.kind === 'new' ? { fleetConfiguration: { ...input.defaults } } : {}),
      message: `${input.authorization.principal} saved the product ${p.name} in the Product Portal. Onboard it for the fleet` +
        (p.kind === 'new' ? ': create its repo and board and commit sdlc.yaml.' : '.'),
    };
    const run = await this.wake(input.authorization, payload, 'start');
    await this.o.registry.recordFlowRun(p.productId, run);
    return run;
  }

  async takeOverApprovedMap(input: MapHandoffInput): Promise<FlowRunRecord> {
    const p = input.product;
    const data = this.o.mapData?.(p.productId, input.mapId, input.revision);
    const repo = p.repos?.[0] ?? '';
    const payload = {
      event: { type: 'phase-start', ...(repo ? { repo } : {}), product: p.productId },
      source: 'product-portal',
      go: { by: input.authorization.principal, at: new Date(this.now()).toISOString() },
      product: productContext(p),
      map: {
        id: input.mapId,
        revision: input.revision,
        ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
        ...(input.approvedRole ? { role: input.approvedRole } : {}),
        ...(input.lockedAt ? { lockedAt: input.lockedAt } : {}),
        ...(data !== undefined ? { data } : {}),
      },
      message: `${input.authorization.principal} approved epic map ${input.mapId} revision ${input.revision} for ${p.name} and told Flow to go. ` +
        'Build and deploy the product from the approved map, using Cody, Rev, Thanos and Tessa.',
    };
    return this.wake(input.authorization, payload, 'go');
  }

  /** Refresh a recorded factory run. Returns the record unchanged when it cannot be read. */
  async refreshRun(record: FlowRunRecord, auth: FlowRunAuthorization): Promise<FlowRunRecord> {
    if (!record.runId || record.state === 'succeeded' || record.state === 'failed') return record;
    const { grant } = this.grantFor(auth);
    if (!grant) return record;
    const res = await this.call(auth.sessionId, grant, 'GET', `/api/v1/runs/${encodeURIComponent(record.runId)}`);
    if (!res || res.status !== 200) return record;
    return applyRunState(record, rec(res.body), this.flowAgentId);
  }
}

export function isFactoryFlowRunner(r: FlowRunner): r is FactoryFlowRunner {
  return (r as FactoryFlowRunner).kind === 'factory';
}
