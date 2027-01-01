// The portal's own way to wake Flo when nobody is signed in: her webhook on the factory, called with a signature
// (docs/flow-handoff.md, "Lost wakes"). The installer gives her the webhook. The portal makes the secret, stores it on the
// factory as a signed-in fleet admin, and keeps its own copy in the data folder. The secret can start Flo and nothing else,
// and is on no page and in no log.

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLOW_HOOK_SECRET, hookCredential, webhookSecretRef } from '../../../thanos/src/deploy-hook.ts';
import { fileLock } from '../file-lock.ts';
import { writeDataFileSync } from '../data-folder-write.ts';
import type { WakeAnswer } from '../fleet/lost-work.ts';
import { rec, type FactoryAnswer } from './factory-client.ts';
import type { FactoryRead } from './factory-prices.ts';
import type { ReadinessItem } from './guided.ts';
import { wakeInput } from './wake-message.ts';

interface Kept {
  agent: string;
  secret: string;
  /** The factory took it. */
  stored?: true;
  /** Calls in a row that the factory did not accept: it can be a short fault, or the secret or the webhook is another one. */
  refused?: { since: string; last: string; times: number };
}

type Ask = (method: 'GET' | 'POST', path: string, body?: unknown) => Promise<FactoryAnswer | null>;

/** So many refusals, over so long, are no short fault. */
const REFUSALS = 3;
const REFUSED_MS = 60 * 60_000;

const UPGRADE = 'A factory admin runs factory fleet upgrade, which sets it or says that the factory must be updated first';
const WITHOUT = 'Until then the work on a map stops when an agent\'s run is lost, and its page says so. Once this is set, it goes on by itself.';
const other = (agent: string, ref: string) => `${agent} has a webhook that the fleet did not set (${ref})`;

export class FlowHook {
  private readonly origin: string;
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;
  private memory?: Kept;
  private setting?: Promise<string | null>;

  constructor(o: { factoryUrl: string; dataDir?: string; fetch?: typeof fetch; now?: () => number }) {
    this.now = o.now ?? Date.now;
    this.origin = new URL(o.factoryUrl).origin;
    this.file = o.dataDir ? join(o.dataDir, 'flow-hook.json') : null;
    this.fetchImpl = o.fetch ?? globalThis.fetch;
  }

  private kept(): Kept | undefined {
    if (!this.file) return this.memory;
    // One that is not there or cannot be read is made again.
    try {
      const k = rec(JSON.parse(readFileSync(this.file, 'utf8')));
      return typeof k.agent === 'string' && typeof k.secret === 'string' && k.secret.length >= 32 ? k as unknown as Kept : undefined;
    } catch { return undefined; }
  }

  private keep(k: Kept): void {
    this.memory = k;
    if (!this.file) return;
    mkdirSync(join(this.file, '..'), { recursive: true });
    writeDataFileSync(this.file, JSON.stringify(k, null, 2), undefined, 0o600);
  }

  /** There is a secret to wake Flo with. It is used also while the factory does not accept it: that can pass. */
  ready(): boolean { return Boolean(this.kept()?.stored); }

  /** The factory has not accepted it for so long that it has to be set up again. */
  broken(): boolean {
    const r = this.kept()?.refused;
    return Boolean(r && r.times >= REFUSALS && Date.parse(r.last) - Date.parse(r.since) >= REFUSED_MS);
  }

  /** Makes the secret and stores it on the factory, when it is missing or no longer accepted. Null when all is set, else why not. */
  setUp(agent: string, ask: Ask): Promise<string | null> {
    return this.setting ??= this.alone(() => this.make(agent, ask), 'another portal is setting it up now; look again in a moment')
      .finally(() => { this.setting = undefined; });
  }

  /** Two portals that each made a secret would keep one and give the factory the other. */
  private async alone<T>(work: () => Promise<T>, busy: T): Promise<T> {
    const release = this.file ? fileLock(`${this.file}.lock`) : () => {};
    if (!release) return busy;
    try { return await work(); } finally { release(); }
  }

  private async make(agent: string, ask: Ask): Promise<string | null> {
    const at = encodeURIComponent(agent);
    const [settings, credentials] = await Promise.all([ask('GET', `/api/v1/agents/${at}/settings`), ask('GET', `/api/v1/keymaster/agents/${at}/credentials`)]);
    if (settings?.status !== 200) return `the settings of ${agent} could not be read from the factory${settings ? ` (HTTP ${settings.status})` : ''}`;
    const ref = webhookSecretRef(settings.body);
    if (ref === undefined) return `${agent} has no webhook on the factory yet. ${UPGRADE}`;
    if (ref !== FLOW_HOOK_SECRET) return other(agent, ref);
    const place = credentials?.status === 200 ? hookCredential(credentials.body, ref) : undefined;
    if (!place) return `the factory did not say where the secret of ${agent}'s webhook is kept`;
    const kept = this.kept();
    if (place.stored && kept?.stored && !this.broken() && kept.agent === agent) return null;
    const secret = randomBytes(32).toString('hex');
    // Kept first: a secret that only the factory has could never be used.
    this.keep({ agent, secret });
    const put = await ask('POST', `/api/v1/keymaster/agents/${at}/credentials/${encodeURIComponent(place.name)}`, { value: secret }).catch(() => null);
    if (put?.status !== 200 && put?.status !== 201) {
      if (kept?.stored) this.keep(kept); // it goes on trying with that one
      return put?.status === 401 || put?.status === 403 ? `you may not store the secret of ${agent}'s webhook on the factory (HTTP ${put.status}). A factory admin does it here`
        : `the factory did not store the secret of ${agent}'s webhook${put ? ` (HTTP ${put.status})` : ''}`;
    }
    this.keep({ agent, secret, stored: true });
    return null;
  }

  /** Wakes Flo with `input`, for the product's team when it has one. The factory starts one run for one `key`, however often it is sent. */
  async wake(input: Record<string, unknown>, key: string, teamId?: string): Promise<WakeAnswer & { state?: string }> {
    const kept = this.kept();
    if (!kept?.stored) return { kind: 'not-sent' };
    const body = JSON.stringify({ ...wakeInput(input), ...(teamId ? { teamId } : {}) });
    let status: number, said: Record<string, unknown>;
    try {
      const res = await this.fetchImpl(`${this.origin}/api/v1/hooks/${encodeURIComponent(kept.agent)}`, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: {
          'content-type': 'application/json', accept: 'application/json',
          'x-factory-signature': 'sha256=' + createHmac('sha256', kept.secret).update(body).digest('hex'),
          'x-github-delivery': createHash('sha256').update(key).digest('hex'),
        },
        body,
      });
      status = res.status;
      said = rec(await res.json().catch(() => null));
    } catch { return { kind: 'unknown' }; }
    if (status === 401 || kept.refused) await this.alone(async () => {
      if (this.kept()?.secret !== kept.secret) return; // set up again meanwhile
      const at = new Date(this.now()).toISOString();
      const { refused, ...rest } = this.kept()!;
      if (status === 401) this.keep({ ...rest, refused: { since: refused?.since ?? at, last: at, times: (refused?.times ?? 0) + 1 } });
      else if (refused && status < 500 && status !== 404) this.keep(rest); // it got past the signature
    }, undefined);
    const run = typeof said.runId === 'string' ? { runId: said.runId } : {};
    // The factory answers when the run has started. Until then it says of the same call only that it has it.
    if (status === 200 && said.duplicate === true && !run.runId) return { kind: 'unknown', taken: true };
    if (status === 202 || (status === 200 && said.duplicate === true)) return { kind: 'started', ...run, ...(typeof said.state === 'string' ? { state: said.state } : {}) };
    if (status === 412 && run.runId) return { kind: 'started', ...run, state: 'PRE_FLIGHT_MISSING_SECRET' };
    if (status >= 500 || status === 408 || status === 429) return { kind: 'unknown' };
    const why: Record<number, string> = {
      200: 'the factory took the call and did not act on it',
      401: 'the factory did not accept the call. It can be a short fault, so the portal tries again',
      402: 'Flo\'s budget is spent. A person raises it on the factory',
      403: 'the factory does not let the portal wake Flo for this product\'s team. A fleet admin lets the portal do it by itself again in fleet setup, under "Each product has its own team"',
      404: 'Flo is not installed on the factory',
      409: 'Flo is paused or isolated on the factory',
      412: 'a secret that Flo needs is missing on the factory',
    };
    return { kind: 'refused', why: why[status] ?? `the factory answered HTTP ${status}` };
  }

  /** What fleet setup shows. `checks`: the portal looks after runs by itself. `seesRuns`: it has a token to read them with. */
  async item(agent: string, read: FactoryRead, checks: boolean, seesRuns = true): Promise<ReadinessItem> {
    const item = (state: ReadinessItem['state'], detail: string, more: Partial<ReadinessItem> = {}): ReadinessItem => ({ id: 'flow-hook', label: 'Lost work is picked up by itself', state, detail, ...more });
    if (!checks) return item('not-ready', `Not ready: the portal's run checks are turned off (PORTAL_RUN_CHECK_SECONDS). ${WITHOUT}`);
    const at = encodeURIComponent(agent);
    const [settings, credentials] = await Promise.all([read(`/api/v1/agents/${at}/settings`), read(`/api/v1/keymaster/agents/${at}/credentials`)]);
    if (settings?.status !== 200) return item('not-checked', `Not checked: the settings of ${agent} could not be read from the factory${settings ? ` (HTTP ${settings.status})` : ''}.`);
    const ref = webhookSecretRef(settings.body);
    if (ref === undefined) return item('not-ready', `Not ready: ${agent} has no webhook on the factory yet. ${UPGRADE}. ${WITHOUT}`);
    if (ref !== FLOW_HOOK_SECRET) return item('not-ready', `Not ready: ${other(agent, ref)}. ${WITHOUT}`);
    const place = credentials?.status === 200 ? hookCredential(credentials.body, ref) : undefined;
    if (!place) return item('not-checked', `Not checked: the factory did not say whether the secret of ${agent}'s webhook is stored.`);
    if (place.stored && this.ready() && !this.broken() && this.kept()?.agent === agent) {
      return item('ready', `Ready: when a run on an approved map has ended or failed and nothing follows, the portal wakes Flo again by itself within minutes, and then after longer and longer pauses.${seesRuns ? '' : ' On this factory it can read runs only while somebody of the team is signed in. Else it goes by what happens on the map, and a lost run of another agent is noticed after an hour.'}`);
    }
    const why = this.broken() ? 'the factory has not accepted the portal\'s calls for over an hour' : 'the portal and the factory do not share a secret for it yet';
    return item('not-ready', `Not ready: ${why}. The portal makes one with your rights when you let it, here or with the next go. ${WITHOUT}`, { canAllow: true });
  }
}
