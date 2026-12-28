// Which fleet agent is calling, on a portal that runs as a factory add-on (docs/portal-sign-in.md, "Agents on a
// factory"). The factory checks the agent's run and its grant, takes every credential off the request, and adds a
// short-lived signed statement. Only that statement is read here: no run token, no person's sign-in, no shared token.

import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const ASSERTION_HEADER = 'x-factory-agent-assertion';
export const FLEET_AGENTS = ['flow', 'rev', 'archie', 'tessa', 'thanos'] as const;
export type FleetAgent = (typeof FLEET_AGENTS)[number];

const TYP = 'factory-addon-agent+jwt';
const MAX_AGE_S = 60;
const TOLERANCE_S = 5;
const KEYS_FOR_MS = 5 * 60_000;
const REREAD_AFTER_MS = 5_000;
const FETCH_LIMIT_MS = 5_000;
const MAX_ASSERTION = 4_096;

export class AgentAssertionSettingsError extends Error {}

export type AgentCaller =
  /** The statement is good and names an agent of this fleet. */
  | { kind: 'agent'; agent: FleetAgent; id: string; run: string }
  /** The statement is good; the agent is not one of this fleet's. */
  | { kind: 'other' }
  | { kind: 'invalid' };

export interface AgentAssertionOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
  /** Full installed agent id -> what it is in the fleet. */
  agents: ReadonlyMap<string, FleetAgent>;
  fetch?: typeof fetch;
  now?: () => number;
}

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512;
const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

function part(s: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  const b = Buffer.from(s, 'base64url');
  return b.toString('base64url') === s ? b : null;
}

function object(b: Buffer | null): Record<string, unknown> | null {
  if (!b) return null;
  try {
    const v = JSON.parse(b.toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch { return null; }
}

export class AgentAssertions {
  private readonly opts: AgentAssertionOptions;
  private readonly now: () => number;
  private keys = new Map<string, KeyObject>();
  private readAt = -Infinity;
  private triedAt = -Infinity;
  private reading: Promise<void> | null = null;

  constructor(opts: AgentAssertionOptions) {
    this.opts = opts;
    this.now = opts.now ?? Date.now;
  }

  /** null when the request carries no statement at all. */
  async callerOf(req: IncomingMessage): Promise<AgentCaller | null> {
    const given = req.headers[ASSERTION_HEADER];
    if (given === undefined) return null;
    // Node joins a header sent twice with a comma, which no statement contains.
    return typeof given === 'string' && given.length <= MAX_ASSERTION ? this.check(given) : { kind: 'invalid' };
  }

  private async check(jwt: string): Promise<AgentCaller> {
    const bad: AgentCaller = { kind: 'invalid' };
    const parts = jwt.split('.');
    if (parts.length !== 3) return bad;
    const head = object(part(parts[0]!));
    const claims = object(part(parts[1]!));
    const signature = part(parts[2]!);
    if (!head || !claims || signature?.length !== 64) return bad;
    if (head.alg !== 'ES256' || head.typ !== TYP || !text(head.kid) || head.crit !== undefined) return bad;
    const { iss, aud, sub, run_id: run, jti, iat, exp } = claims;
    if (iss !== this.opts.issuer || aud !== this.opts.audience || !text(sub) || !text(run) || !text(jti) || !whole(iat) || !whole(exp)) return bad;
    if (exp <= iat || exp - iat > MAX_AGE_S) return bad;
    const key = await this.key(head.kid);
    if (!key || !verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, signature)) return bad;
    // Looked at last: reading the keys may have taken a moment.
    const now = this.now() / 1000;
    if (now > exp + TOLERANCE_S || now < iat - TOLERANCE_S) return bad;
    const agent = this.opts.agents.get(sub);
    return agent ? { kind: 'agent', agent, id: sub, run } : { kind: 'other' };
  }

  private async key(kid: string): Promise<KeyObject | undefined> {
    const fresh = () => this.now() - this.readAt < KEYS_FOR_MS;
    if (fresh() && this.keys.has(kid)) return this.keys.get(kid);
    // Old keys, or a key not seen before: read again, but not more often than every few seconds.
    if (this.reading || this.now() - this.triedAt >= REREAD_AFTER_MS) {
      this.reading ??= this.read().finally(() => { this.reading = null; });
      await this.reading;
    }
    return fresh() ? this.keys.get(kid) : undefined;
  }

  private async read(): Promise<void> {
    this.triedAt = this.now();
    try {
      const r = await (this.opts.fetch ?? fetch)(this.opts.jwksUrl, { redirect: 'error', signal: AbortSignal.timeout(FETCH_LIMIT_MS), headers: { accept: 'application/json' } });
      if (r.status !== 200) return;
      const listed = (await r.json() as { keys?: unknown }).keys;
      if (!Array.isArray(listed)) return;
      const next = new Map<string, KeyObject>();
      for (const k of listed.slice(0, 50) as Array<Record<string, unknown> | null>) {
        if (!k || k.kty !== 'EC' || k.crv !== 'P-256' || !text(k.kid) || (k.alg !== undefined && k.alg !== 'ES256') || (k.use !== undefined && k.use !== 'sig')) continue;
        try { next.set(k.kid, createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: k.x, y: k.y } as JsonWebKey, format: 'jwk' })); } catch { /* not a usable key */ }
      }
      this.keys = next;
      this.readAt = this.triedAt;
    } catch { /* no keys: nothing is accepted once the ones in hand are too old */ }
  }
}

const ID = /^[a-z0-9][a-z0-9-]{0,127}$/;

/**
 * The full ids of the installed fleet agents: PORTAL_<AGENT>_AGENT_ID when it is set, otherwise the id the install gives,
 * `<PORTAL_FLEET_COMPANY>-<agent>`. An agent with neither is not known, so it is let in nowhere.
 */
export function installedFleetAgents(env: NodeJS.ProcessEnv = process.env): Map<string, FleetAgent> {
  const company = env.PORTAL_FLEET_COMPANY?.trim();
  const out = new Map<string, FleetAgent>();
  for (const agent of FLEET_AGENTS) {
    const id = env[`PORTAL_${agent.toUpperCase()}_AGENT_ID`]?.trim() || (company ? `${company}-${agent}` : '');
    if (!id) continue;
    if (!ID.test(id)) throw new AgentAssertionSettingsError(`the id of the ${agent} agent is not an agent id`);
    if (out.has(id)) throw new AgentAssertionSettingsError(`the ${out.get(id)} and ${agent} agents have the same id`);
    out.set(id, agent);
  }
  return out;
}

/** Set up from what the factory gives an add-on. Null when the portal does not run as one. */
export function agentAssertionsFromEnv(env: NodeJS.ProcessEnv = process.env): AgentAssertions | null {
  const addon = env.ADDON_NAME?.trim();
  if (!addon) return null;
  // Without the factory's address the keys cannot be read, so every statement is refused; people can still sign in.
  const factory = env.FACTORY_URL?.trim().replace(/\/+$/, '') ?? '';
  return new AgentAssertions({
    issuer: env.FACTORY_PUBLIC_URL?.trim().replace(/\/+$/, '') || 'agent-factory',
    audience: `addon:${addon}`, jwksUrl: `${factory}/jwks`, agents: installedFleetAgents(env),
  });
}
