// Admin sign-in for the one-command install. Discovers the factory's auth, then uses a saved
// token, the factory CLI loopback login, or device code. Tokens are never printed or written.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadSession } from '../installer/src/store.ts';
import { factoryOrigin } from './factory.ts';

export interface AuthDiscovery {
  origin: string;
  issuer: string;
  deviceAuthorizationEndpoint?: string;
  tokenEndpoint?: string;
  loginPath: string;
}

export interface SignInIo {
  say: (text: string) => void;
  openBrowser?: (url: string) => Promise<void>;
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === 'object' ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function discoverAuth(factoryUrl: string, fetchImpl: typeof fetch = fetch): Promise<AuthDiscovery> {
  const origin = factoryOrigin(factoryUrl);
  const protectedResource = await getJson(`${origin}/.well-known/oauth-protected-resource`, fetchImpl);
  const issuer = typeof protectedResource?.authorization_servers === 'object' && Array.isArray(protectedResource.authorization_servers)
    && typeof protectedResource.authorization_servers[0] === 'string'
    ? protectedResource.authorization_servers[0]
    : origin;
  const meta = await getJson(`${issuer.replace(/\/$/, '')}/.well-known/oauth-authorization-server`, fetchImpl)
    ?? await getJson(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, fetchImpl)
    ?? await getJson(`${origin}/.well-known/oauth-authorization-server`, fetchImpl);
  return {
    origin,
    issuer,
    deviceAuthorizationEndpoint: typeof meta?.device_authorization_endpoint === 'string' ? meta.device_authorization_endpoint : undefined,
    tokenEndpoint: typeof meta?.token_endpoint === 'string' ? meta.token_endpoint : undefined,
    loginPath: '/login',
  };
}

export async function deviceCodeSignIn(
  discovery: AuthDiscovery,
  io: SignInIo,
  fetchImpl: typeof fetch = fetch,
  clientId = 'fleet-install',
): Promise<string> {
  if (!discovery.deviceAuthorizationEndpoint || !discovery.tokenEndpoint) {
    throw new Error('this factory does not advertise device-code sign-in');
  }
  const start = await fetchImpl(discovery.deviceAuthorizationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, scope: 'api' }).toString(),
    redirect: 'error',
  });
  if (!start.ok) throw new Error(`device sign-in failed to start (HTTP ${start.status})`);
  const body = await start.json() as Record<string, unknown>;
  const deviceCode = typeof body.device_code === 'string' ? body.device_code : '';
  const userCode = typeof body.user_code === 'string' ? body.user_code : '';
  const verify = typeof body.verification_uri_complete === 'string'
    ? body.verification_uri_complete
    : typeof body.verification_uri === 'string' ? body.verification_uri : '';
  if (!deviceCode || !userCode || !verify) throw new Error('device sign-in returned an incomplete challenge');
  io.say(`Sign in as admin at ${verify}`);
  io.say(`User code: ${userCode}`);
  if (io.openBrowser) await io.openBrowser(verify).catch(() => undefined);

  const intervalMs = Math.max(1, Number(body.interval) || 5) * 1000;
  const deadline = Date.now() + Math.max(30, Number(body.expires_in) || 600) * 1000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    const poll = await fetchImpl(discovery.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: deviceCode,
        client_id: clientId,
      }).toString(),
      redirect: 'error',
    });
    const tokenBody = await poll.json() as Record<string, unknown>;
    if (poll.ok && typeof tokenBody.access_token === 'string') return tokenBody.access_token;
    const err = typeof tokenBody.error === 'string' ? tokenBody.error : '';
    if (err === 'authorization_pending' || err === 'slow_down') continue;
    throw new Error(`device sign-in failed (${err || `HTTP ${poll.status}`})`);
  }
  throw new Error('device sign-in timed out');
}

/** Token from the environment, never from argv. Empty when the operator has not signed in yet. */
export function tokenFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.FACTORY_TOKEN || env.FACTORY_OPERATOR_TOKEN;
  return raw && raw.trim() ? raw.trim() : undefined;
}

/** Where the factory CLI keeps the key saved by `factory login` on machines without a macOS Keychain. */
export function factoryCliCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'factory-cli', 'credentials.json');
}

function originOrNull(raw: string): string | null {
  try { return new URL(raw).origin; } catch { return null; }
}

/** The prefix `factory login` puts in front of each key it saves; the factory CLI removes it before sending the key. */
const FACTORY_CLI_KEY_PREFIX = 'fk1:';

/**
 * The key `factory login` saved for this factory, without its `fk1:` prefix, or undefined. Only read; never written or printed.
 * An entry that does not start with `fk1:` is not a `factory login` key and counts as no saved sign-in.
 */
export function factoryCliSavedKey(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let all: unknown;
  try { all = JSON.parse(readFileSync(factoryCliCredentialsPath(env), 'utf8')); } catch { return undefined; }
  if (!all || typeof all !== 'object' || Array.isArray(all)) return undefined;
  const want = originOrNull(factoryOrigin(factoryUrl));
  if (!want) return undefined;
  for (const [key, value] of Object.entries(all as Record<string, unknown>)) {
    if (typeof value !== 'string' || originOrNull(key) !== want) continue;
    const stored = value.trim();
    if (!stored.startsWith(FACTORY_CLI_KEY_PREFIX)) continue;
    const secret = stored.slice(FACTORY_CLI_KEY_PREFIX.length).trim();
    if (secret) return secret;
  }
  return undefined;
}

/** The macOS Keychain service under which the factory CLI keeps what `factory login` saved. */
const FACTORY_CLI_KEYCHAIN_SERVICE = 'com.beercanlabs.factory-cli';

/** The fk1: entry `factory login` saved, without its prefix, or undefined when it is not a factory login key. */
function factoryLoginKeyFrom(stored: string): string | undefined {
  const value = stored.trim();
  if (!value.startsWith(FACTORY_CLI_KEY_PREFIX)) return undefined;
  const secret = value.slice(FACTORY_CLI_KEY_PREFIX.length).trim();
  return secret || undefined;
}

/**
 * The key `factory login` saved for this factory in the macOS Keychain, without its `fk1:` prefix, or undefined.
 * On macOS the factory CLI keeps it there instead of in credentials.json (service com.beercanlabs.factory-cli,
 * account = the factory origin). Read the same way the factory CLI reads it; the key comes back on the child's
 * stdout, which is captured, never printed, and never put on a command line. Only read; never written or copied.
 * Not read on other platforms. A missing `security`, a failed or timed-out read, no entry for that factory, or an
 * entry that is not a `factory login` key counts as no saved sign-in.
 */
export function factoryCliKeychainKey(factoryUrl: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | undefined {
  if (platform !== 'darwin') return undefined;
  const want = originOrNull(factoryOrigin(factoryUrl));
  if (!want) return undefined;
  // One run reads the Keychain for a factory at most once (review of #144): later uses in the same run, such as
  // listing the saved sign-ins that must not be printed, reuse that read, so a slow `security` waits once.
  const cacheKey = JSON.stringify([want, env.HOME ?? '', env.PATH ?? '', platform]);
  if (keychainReads.has(cacheKey)) return keychainReads.get(cacheKey);
  const key = readKeychainKey(want, env);
  keychainReads.set(cacheKey, key);
  return key;
}

/** Keychain reads already made in this run, by factory origin, home, PATH and platform. Held in memory only. */
const keychainReads = new Map<string, string | undefined>();

function readKeychainKey(want: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const r = spawnSync('security', ['find-generic-password', '-s', FACTORY_CLI_KEYCHAIN_SERVICE, '-a', want, '-w'], {
      encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], env, maxBuffer: 1024 * 1024,
    });
    if (r.error || r.status !== 0 || typeof r.stdout !== 'string') return undefined;
    return factoryLoginKeyFrom(r.stdout);
  } catch {
    return undefined;
  }
}

/**
 * The session an earlier fleet sign-in saved for this factory (session.json), as stored, or undefined.
 * Only read; never written or printed.
 */
export function savedSessionStored(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const session = loadSession(factoryOrigin(factoryUrl), env);
    if (session && typeof session.token === 'string' && session.token.trim()) return session.token.trim();
  } catch { /* unreadable or malformed: no saved session */ }
  return undefined;
}

/**
 * The saved session token as it is sent: a token stored with its fk1: prefix is sent without it, the same way the
 * factory CLI treats a saved key; any other token is sent as stored. A session that is only fk1: is no saved session.
 */
export function savedSessionToken(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const stored = savedSessionStored(factoryUrl, env);
  if (!stored) return undefined;
  if (stored.startsWith(FACTORY_CLI_KEY_PREFIX)) return stored.slice(FACTORY_CLI_KEY_PREFIX.length).trim() || undefined;
  return stored;
}

/**
 * Every saved sign-in for this factory, in the documented order: the saved session (session.json), the key
 * factory login saved in credentials.json, and, on macOS, the key factory login saved in the macOS Keychain.
 * Duplicates are listed once. When the factory refuses one with HTTP 401, the next one is tried.
 */
export function savedSignInCandidates(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const all = [savedSessionToken(factoryUrl, env), factoryCliSavedKey(factoryUrl, env), factoryCliKeychainKey(factoryUrl, env)];
  return [...new Set(all.filter((v): v is string => typeof v === 'string' && v.length > 0))];
}

/**
 * A saved sign-in for this factory: the session an earlier fleet sign-in saved (session.json),
 * else the key `factory login` saved in the factory CLI credentials file, else, on macOS, the Keychain key.
 * Undefined when there is none.
 */
export function savedSignIn(factoryUrl: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return savedSignInCandidates(factoryUrl, env)[0];
}
