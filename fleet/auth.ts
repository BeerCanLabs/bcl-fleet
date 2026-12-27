// Admin sign-in for the one-command install: a token in the environment, a saved sign-in, or an interactive sign-in
// through the installer's sign-in (installer/src/auth.ts). Tokens are never printed.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadSession } from '../installer/src/store.ts';
import { discoverAuth as discoverInstallerAuth, signIn as installerSignIn } from '../installer/src/auth.ts';
import { factoryOrigin } from './factory.ts';

export interface SignInIo {
  say: (text: string) => void;
  openBrowser?: (url: string) => Promise<void>;
}

/**
 * Interactive admin sign-in (#181): the same sign-in as `node installer/src/cli.ts fleet install`. It discovers how
 * the factory authenticates and signs in through the browser (the factory login, or OAuth with PKCE, on a loopback
 * address), or with a device code when the factory offers nothing else. The OAuth and device-code sign-ins register
 * a client with the factory first; no fixed client id is sent. The session is kept where the installer keeps it.
 */
export async function signInInteractively(origin: string, io: SignInIo, fetchImpl: typeof fetch = fetch, env?: NodeJS.ProcessEnv): Promise<string> {
  const discovery = await discoverInstallerAuth(origin, { fetch: fetchImpl, say: io.say });
  const session = await installerSignIn(discovery, undefined, { fetch: fetchImpl, say: io.say, openBrowser: io.openBrowser, env });
  return session.token;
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

const KEYCHAIN_TIMEOUT_MS = 10_000;

/** How long a Keychain read may take. BCL_FLEET_KEYCHAIN_TIMEOUT_MS can only shorten it (tests). */
function keychainTimeoutMs(env: NodeJS.ProcessEnv): number {
  const n = Number(env.BCL_FLEET_KEYCHAIN_TIMEOUT_MS);
  return Number.isInteger(n) && n > 0 && n < KEYCHAIN_TIMEOUT_MS ? n : KEYCHAIN_TIMEOUT_MS;
}

function readKeychainKey(want: string, env: NodeJS.ProcessEnv): string | undefined {
  try {
    const r = spawnSync('security', ['find-generic-password', '-s', FACTORY_CLI_KEYCHAIN_SERVICE, '-a', want, '-w'], {
      encoding: 'utf8', timeout: keychainTimeoutMs(env), killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], env, maxBuffer: 1024 * 1024,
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
