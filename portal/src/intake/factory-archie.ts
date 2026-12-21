// Start Archie in the factory when a product member submits a PRD, and read Archie's run
// (docs/archie-intent-map.md, gap 11). The portal wakes Archie with the signed-in person's own factory
// authorization. It never drafts the map itself on this path and never stores a token on a record.

import { readFileSync } from 'node:fs';
import type { Product } from '../registry/product.ts';
import type { FactoryGrant, SessionStore } from '../session.ts';
import type { FlowRunAuthorization } from '../setup/flow-run.ts';
import { companyFromHost } from '../../../fleet/company.ts';
import { COMPANY_SLUG } from '../../../fleet/ids.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { ambiguousMessage, pickInstalledAgent } from '../setup/installed-agent.ts';

export type ArchieRunState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface ArchieRunRecord {
  sessionId: string;
  productId: string;
  submittedBy: string;
  runner: 'factory' | 'local-stand-in';
  archieAgentId: string;
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  draftRevision?: number;
  submittedAt: string;
  updatedAt: string;
}

export interface ArchieStartResult {
  runId: string;
  state: ArchieRunState;
  progress: string;
  failure?: string;
  /** The Archie agent id the portal used, when it looked it up on the factory agent list. */
  agentId?: string;
}

export type ArchieRunRead =
  | { ok: true; state: string; result?: unknown; error?: string }
  | { ok: false; status?: number };

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const ARCHIE_END_FAILED = new Set(['FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

/** Archie's agent id on the factory: explicit, else <company>-archie with the installer's company rule. */
export function archieAgentIdFromEnv(env: Record<string, string | undefined>, factoryUrl: string): string {
  const explicit = env.PORTAL_ARCHIE_AGENT_ID?.trim();
  if (explicit) return explicit;
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  if (company && COMPANY_SLUG.test(company)) return `${company}-archie`;
  return `${companyFromHost(new URL(factoryUrl).host)}-archie`;
}

let skillText: string | undefined;
/** The intent map skill's SKILL.md, vendored from BeerCanLabs/intent-map (skills/intent-map). */
export function intentMapSkillText(): string {
  skillText ??= readFileSync(new URL('../../../skills/intent-map/SKILL.md', import.meta.url), 'utf8');
  return skillText;
}

export const INTENT_MAP_REPLY_FORMAT = {
  instruction: 'End your final reply with one fenced json block holding the intent map. Use an epic map (epic-map-v3) for one epic, or an initiative map (initiative-map-v1) plus one epic map per epic. Each initiative epic names its epic map in epic_map. Do not approve the map.',
  shape: { intentMap: { initiative: 'initiative-map-v1 JSON, or null for one epic', epics: ['epic-map-v3 JSON'] } },
};

export interface RevisionRequest {
  product: Product;
  mapId: string;
  revision: number;
  map: unknown;
  comments: Array<{ author: string; target: { kind: string; id: string }; text: string }>;
  authorization: FlowRunAuthorization;
}

export interface FactoryArchieOptions {
  factoryUrl: string;
  archieAgentId: string;
  sessions: SessionStore;
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  /** Look up the installed Archie on the factory agent list when no id or company was set. Default true. */
  findInstalled?: boolean;
}

export class FactoryArchieRunner {
  readonly kind = 'factory';
  readonly archieAgentId: string;
  private readonly apiOrigin: string;
  private readonly o: FactoryArchieOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly findInstalled: boolean;

  constructor(opts: FactoryArchieOptions) {
    this.o = opts;
    this.findInstalled = opts.findInstalled ?? true;
    this.archieAgentId = opts.archieAgentId;
    this.apiOrigin = new URL(opts.factoryUrl).origin;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? Date.now;
  }

  private async refresh(sessionId: string, grant: FactoryGrant): Promise<FactoryGrant | null> {
    if (!grant.refreshToken) return null;
    try {
      const res = await this.fetchImpl(grant.tokenEndpoint, {
        method: 'POST',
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
      if (!res.ok || typeof b.access_token !== 'string') return null;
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

  /** The wake input handed to Archie for a submitted PRD. */
  input(product: Product, prd: string, submittedBy: string): Record<string, unknown> {
    return {
      event: { type: 'prd-submitted', product: product.productId },
      source: 'product-portal',
      submittedBy,
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      prd,
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', instructions: intentMapSkillText() },
      reply: INTENT_MAP_REPLY_FORMAT,
      message: `${submittedBy} gave you this PRD for ${product.name} in the Product Portal. ` +
        'Turn it into an intent map using the intent map skill, and return the intent map data in your final reply as the reply format says.',
    };
  }

  async start(opts: { product: Product; prd: string; authorization: FlowRunAuthorization }): Promise<ArchieStartResult> {
    return this.wake(opts.authorization, this.input(opts.product, opts.prd, opts.authorization.principal), 'submit the PRD again');
  }

  /**
   * Start Archie in the factory to revise an epic map from the team's comments (docs/archie-intent-map.md,
   * section 6), the same way a submitted PRD starts Archie.
   */
  async startRevision(opts: RevisionRequest): Promise<ArchieStartResult> {
    return this.wake(opts.authorization, this.revisionInput(opts), 'send the comments again');
  }

  /** The wake input handed to Archie when the team sends comments on an epic map. */
  revisionInput(opts: RevisionRequest): Record<string, unknown> {
    const product = opts.product;
    const sentBy = opts.authorization.principal;
    return {
      event: { type: 'map-comments-sent', product: product.productId, map: opts.mapId, revision: opts.revision },
      source: 'product-portal',
      submittedBy: sentBy,
      product: {
        id: product.productId,
        name: product.name,
        ...(product.kind ? { kind: product.kind } : {}),
        ...(product.purpose ? { purpose: product.purpose } : {}),
        repos: product.repos ?? [],
        ...(product.board ? { board: product.board } : {}),
      },
      map: { id: opts.mapId, revision: opts.revision, data: opts.map },
      comments: opts.comments.map((c) => ({ author: c.author, target: { kind: c.target.kind, id: c.target.id }, text: c.text })),
      skill: { id: 'intent-map', source: 'BeerCanLabs/intent-map', instructions: intentMapSkillText() },
      reply: {
        ...INTENT_MAP_REPLY_FORMAT,
        instruction: 'Return the revised epic map. ' + INTENT_MAP_REPLY_FORMAT.instruction,
      },
      message: `${sentBy} sent you the team's comments on epic map ${opts.mapId} (revision ${opts.revision}) for ${product.name} in the Product Portal. ` +
        'Revise this epic map from the comments using the intent map skill and its revision loop: patch only what the comments change, ' +
        'keep every untouched slice, demo and id, and bump the map version. Return the revised map in your final reply as the reply format says.',
    };
  }

  private async wake(authorization: FlowRunAuthorization, input: Record<string, unknown>, again: string): Promise<ArchieStartResult> {
    const used = { id: '' };
    const result = await this.wakeInner(authorization, input, again, used);
    return used.id && !result.agentId ? { ...result, agentId: used.id } : result;
  }

  private async wakeInner(auth: FlowRunAuthorization, input: Record<string, unknown>, again: string, used: { id: string }): Promise<ArchieStartResult> {
    let archie = this.archieAgentId;
    const failed = (progress: string, failure: string, runId = ''): ArchieStartResult =>
      ({ runId, state: 'failed', progress, failure });
    assertNoSecrets({ ...input, skill: undefined });
    let grant = auth.sessionId ? this.o.sessions.get(auth.sessionId)?.factoryGrant : undefined;
    if (!grant) {
      return failed('Archie was not started.',
        `The portal has no factory authorization for you. Sign in with the Agent Factory, then ${again}.`);
    }
    if (this.findInstalled && auth.sessionId) {
      const list = await this.call(auth.sessionId, grant, 'GET', '/api/v1/registry/agents');
      const pick = pickInstalledAgent('archie', archie, list);
      if (pick.kind === 'ambiguous') {
        return failed('Archie was not started.', ambiguousMessage('archie', archie, pick.candidates));
      }
      archie = pick.id;
      used.id = archie;
      // The list read may have refreshed an expired token; use the grant as it is now.
      grant = this.o.sessions.get(auth.sessionId)?.factoryGrant ?? grant;
    }
    const res = await this.call(auth.sessionId, grant, 'POST', `/api/v1/agents/${encodeURIComponent(archie)}/wake`, { input });
    if (!res) {
      return failed('Archie was not started.',
        `The factory could not be reached, so Archie was not started. ${again[0]!.toUpperCase() + again.slice(1)} when it is back.`);
    }
    const b = rec(res.body);
    if (res.status === 200 || res.status === 202) {
      const runId = typeof b.runId === 'string' ? b.runId : '';
      if (!runId) return failed('Archie was not started.', 'The factory accepted the start but returned no run id.');
      const state = String(b.state ?? '');
      if (ARCHIE_END_FAILED.has(state)) {
        const err = typeof b.error === 'string' && b.error ? ` ${b.error}` : '';
        return failed(`Archie's run ${runId} in the factory ended ${state}.`, `Archie's run ${runId} in the factory ended ${state}.${err}`, runId);
      }
      return state === 'QUEUED'
        ? { runId, state: 'queued', progress: `Archie is queued in the factory (run ${runId}).` }
        : { runId, state: 'running', progress: `Archie started in the factory (run ${runId}).` };
    }
    if (res.status === 412 && typeof b.runId === 'string') {
      return failed('Archie could not start.', 'Archie cannot start: a required secret is not bound on the factory.', b.runId);
    }
    const reasons: Record<number, string> = {
      401: `Your factory sign-in has expired. Sign in again, then ${again}.`,
      403: `The factory refused: you are not allowed to start Archie (${archie}).`,
      404: `Archie (${archie}) is not installed on the factory.`,
      409: `Archie (${archie}) is paused or isolated on the factory.`,
      402: "The factory refused: Archie's budget is exceeded.",
      412: 'Archie cannot start: a required secret is not bound on the factory.',
    };
    return failed('Archie could not start.', reasons[res.status] ?? `The factory could not start Archie (HTTP ${res.status}).`);
  }

  /** Read a run with the reader's factory authorization. ok false when it cannot be read. */
  async readRun(runId: string, auth: FlowRunAuthorization): Promise<ArchieRunRead> {
    const grant = auth.sessionId ? this.o.sessions.get(auth.sessionId)?.factoryGrant : undefined;
    if (!grant || !runId) return { ok: false };
    const res = await this.call(auth.sessionId, grant, 'GET', `/api/v1/runs/${encodeURIComponent(runId)}`);
    if (!res) return { ok: false };
    if (res.status !== 200) return { ok: false, status: res.status };
    const b = rec(res.body);
    return {
      ok: true,
      state: String(b.state ?? ''),
      ...(b.result !== undefined ? { result: b.result } : {}),
      ...(typeof b.error === 'string' ? { error: b.error } : {}),
    };
  }
}
