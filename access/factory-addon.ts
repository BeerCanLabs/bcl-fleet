// How a fleet agent running on a factory calls the Product Portal (docs/portal-sign-in.md, "Agents on a factory").
// It needs a factory that supports agent calls to add-ons. The factory gives the run an address and checks the run
// token there; the portal gets a signed statement of which agent is calling, never the token. The one TypeScript helper
// for this: Thanos and Tessa both use it.

export const PORTAL_ADDRESS = 'FACTORY_ADDON_FLEET_URL';
const GATEWAY = 'FACTORY_GATEKEEPER_EGRESS_URL';
const RUN_TOKEN = 'FACTORY_RUN_TOKEN';
const TIMEOUT_MS = 20_000;

type Env = Record<string, string | undefined>;

/** Whether this process is an agent's run on a factory. There the portal is asked every time; nothing kept here counts. */
export const onFactory = (env: Env = process.env): boolean => Boolean(env[RUN_TOKEN]?.trim());

export class PortalCallError extends Error {
  /** 0 when there was no answer, or no call was made. */
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

const NOT_SUPPORTED = 'this agent has no way to call the Product Portal. It needs a factory that supports agent calls to add-ons, and a fleet install that granted this agent its Portal actions (factory fleet install or upgrade).';

/** The factory's own refusals, in plain words. Anything else is the portal's. */
const REASONS: Record<string, string> = {
  invalid_run_token: 'the factory did not accept this run',
  run_not_live: 'the factory says this run has ended',
  isolated: 'this agent is isolated on the factory, so it may call nothing',
  addon_not_granted: 'this agent is not granted the Product Portal; run the fleet install or upgrade again',
  addon_action_not_granted: 'this agent is not granted this Portal action; run the fleet install or upgrade again',
  role_not_allowed: 'the factory does not let this agent call the Product Portal',
  request_too_large: 'the request is larger than the factory passes on',
  paused: 'the Product Portal is paused on the factory',
  unhealthy: 'the Product Portal is not healthy on the factory',
  addon_unavailable: 'the Product Portal is not running on the factory',
  assertion_unavailable: 'the factory could not say who is calling',
  upstream_unreachable: 'the factory could not reach the Product Portal',
  upstream_timeout: 'the Product Portal did not answer the factory in time',
  agent_assertion_invalid: 'the Product Portal did not accept the factory\'s statement of who is calling',
  agent_not_in_fleet: 'the Product Portal does not know this agent as one of the fleet\'s',
  agent_not_allowed: 'the Product Portal does not let this agent do that',
};

function connection(env: Env): { base: string; token: string } {
  const base = (env[PORTAL_ADDRESS] ?? '').trim().replace(/\/+$/, '');
  const token = (env[RUN_TOKEN] ?? '').trim();
  if (!base || !token) throw new PortalCallError(0, 'addon_calls_not_supported', NOT_SUPPORTED);
  const gateway = (env[GATEWAY] ?? '').trim().replace(/\/+$/, '');
  let ok = /^https?:$/.test(URL.canParse(base) ? new URL(base).protocol : '') && !/[?#@\s]/.test(base);
  // The run token goes to the factory's gateway and nowhere else.
  if (gateway) ok = ok && base === `${gateway}/addons/fleet`;
  if (!ok) throw new PortalCallError(0, 'addon_address_invalid', `${PORTAL_ADDRESS} is not the factory's address for the Product Portal, so the run token is not sent there.`);
  return { base, token };
}

export interface PortalCallOptions { env?: Env; fetch?: typeof fetch; /** Waits between tries when there is no usable answer. */ retryMs?: number[] }

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One call. `path` is the portal's own path and every action here can be sent twice safely, so a call that got no
 * answer, or 502, 503 or 504, is tried again. Returns the body of a 2xx answer; throws PortalCallError for anything else.
 */
export async function callPortal<T = Record<string, unknown>>(method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown, opts: PortalCallOptions = {}): Promise<T> {
  const { base, token } = connection(opts.env ?? process.env);
  const waits = opts.retryMs ?? [500, 2_000];
  for (let i = 0; ; i++) {
    let failure: PortalCallError;
    try {
      const r = await (opts.fetch ?? fetch)(base + path, {
        method, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const answer = await r.json().catch(() => undefined) as { error?: unknown; errors?: unknown } | undefined;
      if (r.ok && answer && typeof answer === 'object') return answer as T;
      const code = typeof answer?.error === 'string' && /^[a-z0-9_]{1,60}$/.test(answer.error) ? answer.error : '';
      const said = Array.isArray(answer?.errors) ? answer.errors.filter((e) => typeof e === 'string').join(' ').slice(0, 400) : '';
      const reason = Object.hasOwn(REASONS, code) ? REASONS[code]! : said
        || (r.status === 404 && code === 'not_found' ? 'the Product Portal has no such address; it may be an earlier version' : `the Product Portal answered ${r.status}${code ? ` (${code})` : ''}`);
      failure = new PortalCallError(r.ok ? 0 : r.status, code, reason);
    } catch (e) {
      if (e instanceof PortalCallError) throw e;
      failure = new PortalCallError(0, 'no_answer', 'the Product Portal gave no answer');
    }
    if (i >= waits.length || ![0, 502, 503, 504].includes(failure.status)) throw failure;
    await wait(waits[i]!);
  }
}
