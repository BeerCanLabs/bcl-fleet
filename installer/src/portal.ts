// Map demo d11: the install puts the Product Portal on the factory as the add-on service `fleet`, reached at
// <factory>/fleet (docs/it/install-path.md, "The install puts the Portal at /fleet"). The factory side is
// agent-factory docs/design/addon-services.md: PUT and GET /api/v1/addons/:name.

import type { FactoryTransport } from './factory.ts';
import { redact } from './secrets.ts';

export const PORTAL_ADDON = 'fleet';
export const PORTAL_PORT = 8080;
export const PORTAL_HEALTH_PATH = '/healthz';
/** The same rule as the factory's add-on contract (PINNED_IMAGE): `<repository>@sha256:<64 hex>`. */
export const PINNED_IMAGE = /^[a-z0-9][a-z0-9._\-/:]*@sha256:[0-9a-f]{64}$/;

export const BUILD_PORTAL_STEP = 'build the Portal image (docker build -f portal/Dockerfile .), push it to a registry the factory pulls from, and rerun with --portal-image';

export function portalImageIssue(image: string): string | undefined {
  return PINNED_IMAGE.test(image) ? undefined : `the Portal image must be pinned by digest (<repository>@sha256:<64 hex>), got ${image}`;
}

/**
 * The Portal lets no agent in without PORTAL_AGENT_TOKENS. An add-on definition takes plain settings only, and the
 * factory refuses a secret in one, so the install cannot give it (docs/it/install-path.md, "Agent tokens").
 */
export const AGENT_TOKENS_MISSING = 'PORTAL_AGENT_TOKENS is not set on the Portal add-on, so no agent can call the Portal: '
  + 'the factory\'s add-on definition takes no secret reference, and a token must not go in a plain setting.';

/** The plain settings the Portal needs from the install. Everything else the factory sets (ADDON_*, FACTORY_*). */
export function portalSettings(company: string): Record<string, string> {
  return { PORTAL_FLEET_COMPANY: company };
}

export function portalUrl(factory: string): string {
  return `${factory.replace(/\/+$/, '')}/${PORTAL_ADDON}`;
}

interface AddonRecord {
  image?: string;
  state?: string;
  health?: string;
  revision?: number;
  port?: number;
  healthPath?: string;
  settings?: Record<string, string>;
  egress?: { routes?: string[] };
}

export type PortalResult =
  | { status: 'installed' | 'upgraded' | 'restarted' | 'unchanged'; url: string; image: string; state: 'running'; revision?: number }
  | { status: 'open-step'; url: string; image?: string; step: string; state?: string; health?: string }
  | { status: 'failed'; url: string; image?: string; reason: string };

function sameSettings(a: Record<string, string> | undefined, b: Record<string, string>): boolean {
  const x = a ?? {};
  const keys = new Set([...Object.keys(x), ...Object.keys(b)]);
  for (const k of keys) if (x[k] !== b[k]) return false;
  return true;
}

/** The factory's reasons from an error answer: the field errors, the message, or the error code. */
function reasonsOf(status: number, body: unknown): string {
  const o = (body && typeof body === 'object' ? body : {}) as { error?: unknown; message?: unknown; errors?: unknown; reasons?: unknown };
  const parts: string[] = [];
  if (Array.isArray(o.errors)) {
    for (const e of o.errors) {
      const f = e as { field?: unknown; message?: unknown };
      parts.push(typeof f === 'object' && f ? `${String(f.field ?? '')}: ${String(f.message ?? '')}` : String(e));
    }
  }
  if (Array.isArray(o.reasons)) parts.push(...o.reasons.map(String));
  if (typeof o.message === 'string') parts.push(o.message);
  const code = typeof o.error === 'string' ? `, ${o.error}` : '';
  return `HTTP ${status}${code}${parts.length ? `: ${parts.join('; ')}` : ''}`;
}

function record(body: unknown): AddonRecord {
  return (body && typeof body === 'object' ? body : {}) as AddonRecord;
}

async function readPortal(transport: FactoryTransport): Promise<{ status: number; record?: AddonRecord; body: unknown }> {
  const r = await transport.request('GET', `/api/v1/addons/${PORTAL_ADDON}`);
  return { status: r.status, body: r.body, ...(r.status === 200 ? { record: record(r.body) } : {}) };
}

export interface InstallPortalOptions {
  transport: FactoryTransport;
  factory: string;
  company: string;
  /** The image given with --portal-image or portalImage in fleet.json; undefined when none was given. */
  image?: string;
  /** How long to wait for the Portal to run. Default about 3 minutes. */
  timeoutMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  tokens?: Array<string | undefined>;
}

function scrub(text: string, tokens: Array<string | undefined> = []): string {
  let s = text;
  for (const t of tokens) if (t && t.length >= 4) s = s.split(t).join('[redacted:token]');
  return redact(s);
}

/**
 * Installs or upgrades the Portal add-on, then waits until the factory reports it running. Writes nothing when the
 * factory already runs the same image with the same settings. Never throws for an HTTP answer: a failure is returned.
 */
export async function installPortal(opts: InstallPortalOptions): Promise<PortalResult> {
  const url = portalUrl(opts.factory);
  const settings = portalSettings(opts.company);
  const current = await readPortal(opts.transport);
  if (current.status !== 200 && current.status !== 404) {
    return { status: 'failed', url, image: opts.image, reason: scrub(`the factory did not report the Portal add-on (${reasonsOf(current.status, current.body)})`, opts.tokens) };
  }
  // With no image given, the image the factory already runs is kept.
  const image = opts.image ?? current.record?.image;
  if (!image) return { status: 'open-step', url, step: BUILD_PORTAL_STEP };
  // Kept only when the factory runs (or is starting) exactly this definition. A failed add-on is sent again: only a
  // PUT makes the factory start its host again.
  const rec = current.record;
  const keep = Boolean(rec && rec.image === image && sameSettings(rec.settings, settings)
    && (rec.port ?? PORTAL_PORT) === PORTAL_PORT && (rec.healthPath ?? PORTAL_HEALTH_PATH) === PORTAL_HEALTH_PATH
    && (rec.state === 'running' || rec.state === 'starting'));

  let revision = current.record?.revision;
  let state = current.record?.state;
  let health = current.record?.health;
  let written: 'installed' | 'upgraded' | 'restarted' | 'unchanged' = 'unchanged';
  if (!keep) {
    const put = await opts.transport.request('PUT', `/api/v1/addons/${PORTAL_ADDON}`, {
      image, port: PORTAL_PORT, healthPath: PORTAL_HEALTH_PATH, settings,
      // A PUT replaces the whole definition: the egress routes an admin granted are sent back as they are.
      ...(rec?.egress ? { egress: rec.egress } : {}),
    });
    if (put.status === 501) {
      return { status: 'open-step', url, image, step: `this factory has no add-on host, so the Portal cannot run on it (${scrub(reasonsOf(put.status, put.body), opts.tokens)}); a factory admin enables add-on services, then rerun the install` };
    }
    if (put.status !== 200 && put.status !== 201) {
      return { status: 'failed', url, image, reason: scrub(`the factory refused the Portal add-on (${reasonsOf(put.status, put.body)})`, opts.tokens) };
    }
    written = put.status === 201 ? 'installed' : rec?.image === image && rec.state === 'failed' ? 'restarted' : 'upgraded';
    const r = record(put.body);
    revision = r.revision ?? revision;
    state = r.state;
    health = r.health;
  }

  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.timeoutMs ?? 180_000);
  const pollMs = opts.pollMs ?? 3000;
  // `failed` does not end the wait: the factory reports failed for any 5xx from the health path, also while the
  // Portal is still booting. The wait ends when it runs, or at the deadline with the last health text.
  while (state !== 'running') {
    if (now() >= deadline) break;
    await sleep(pollMs);
    const r = await readPortal(opts.transport);
    if (r.status !== 200) {
      return { status: 'failed', url, image, reason: scrub(`the factory did not report the Portal add-on after the install (${reasonsOf(r.status, r.body)})`, opts.tokens) };
    }
    state = r.record?.state;
    health = r.record?.health;
    revision = r.record?.revision ?? revision;
  }
  if (state === 'running') return { status: written, url, image, state: 'running', ...(revision !== undefined ? { revision } : {}) };
  const healthText = health ? `health: ${health}` : 'no health reported';
  const step = state === 'failed'
    ? `the Portal add-on failed on the factory (${healthText}); check the image and the factory's add-on host, then rerun the install`
    : `the Portal add-on is not running yet (state ${state ?? 'unknown'}, ${healthText}); rerun the install or factory fleet status to check it again`;
  return { status: 'open-step', url, image, step: scrub(step, opts.tokens), ...(state ? { state } : {}), ...(health ? { health } : {}) };
}

export function renderPortal(r: PortalResult): string {
  if (r.status === 'open-step') return `Portal: open step: ${r.step}\n`;
  if (r.status === 'failed') return `Portal: failed: ${r.reason}\n`;
  const what = r.status === 'unchanged' ? 'running, unchanged' : `${r.status}, running`;
  return `Portal: ${what} (${r.image}). The fleet admin signs in at ${r.url}\nPortal agents: ${AGENT_TOKENS_MISSING}\n`;
}

export type PortalStatus =
  | { installed: true; url: string; state: string; health?: string; image?: string; revision?: number }
  | { installed: false; url: string }
  | { installed: 'unknown'; url: string; reason: string };

/** For fleet status: reads the Portal add-on record only. */
export async function portalStatus(transport: FactoryTransport, factory: string): Promise<PortalStatus> {
  const url = portalUrl(factory);
  const r = await readPortal(transport).catch((e: unknown) => ({ status: 0, body: { message: e instanceof Error ? e.message : String(e) } as unknown, record: undefined }));
  if (r.status === 404) return { installed: false, url };
  if (r.status !== 200 || !r.record) return { installed: 'unknown', url, reason: r.status ? reasonsOf(r.status, r.body) : 'the factory did not answer' };
  const rec = r.record;
  return {
    installed: true, url, state: rec.state ?? 'unknown',
    ...(rec.health ? { health: rec.health } : {}), ...(rec.image ? { image: rec.image } : {}), ...(rec.revision !== undefined ? { revision: rec.revision } : {}),
  };
}

export function renderPortalStatus(s: PortalStatus): string {
  if (s.installed === false) return `Portal: not installed at ${s.url}. Open step: ${BUILD_PORTAL_STEP}.\n`;
  if (s.installed === 'unknown') return `Portal: could not be read (${s.reason}).\n`;
  return `Portal: installed, state ${s.state}${s.health ? ` (health: ${s.health})` : ''}, at ${s.url}${s.image ? ` (${s.image})` : ''}\nPortal agents: ${AGENT_TOKENS_MISSING}\n`;
}
