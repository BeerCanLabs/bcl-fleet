// Discover how a factory authenticates, then sign in with a browser (PKCE) or a device code.
// The installer never asks for a GitHub token, a cloud credential or a model key.

import { READ_TIMEOUT_MS } from './factory.ts';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadSession, saveSession, type SessionRecord } from './store.ts';
import { normalizeFactoryUrl } from './url.ts';

export type AuthMethod = 'pkce' | 'device';

export interface AuthDiscovery {
  factoryUrl: string;
  issuer: string;
  methods: Array<'factory-login' | 'oauth-pkce' | 'device-code'>;
  authorizationEndpoint?: string;
  tokenEndpoint?: string;
  deviceAuthorizationEndpoint?: string;
  registrationEndpoint?: string;
  resource: string;
  factoryLogin: boolean;
  /** Where the browser sign-in starts. The factory ends it at its sign-in address, which can be another host. */
  loginUrl: string;
}

export interface AuthDeps {
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  say?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** A sign-in request that is not answered fails instead of waiting for ever. */
function timed(fetchImpl: typeof fetch): typeof fetch {
  return (input, init) => fetchImpl(input, { signal: AbortSignal.timeout(READ_TIMEOUT_MS), ...init });
}

async function getJson(fetchImpl: typeof fetch, url: string): Promise<{ status: number; body: unknown }> {
  try {
    const res = await fetchImpl(url, { method: 'GET', redirect: 'manual', headers: { accept: 'application/json' } });
    const text = await res.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

/** The factory's sign-in address when it has a login page of its own, else the factory URL. */
async function signInAddress(fetchImpl: typeof fetch, url: string, issuer: string, answers: (status: number) => boolean): Promise<string> {
  let at: string;
  try { at = new URL(normalizeFactoryUrl(issuer)).origin; } catch { return url; }
  if (at === new URL(url).origin) return url;
  return answers((await getJson(fetchImpl, `${at}/login`)).status) ? at : url;
}

/** Probe well-known documents and the factory login page. No credential is sent. */
export async function discoverAuth(factoryUrl: string, deps: AuthDeps = {}): Promise<AuthDiscovery> {
  const url = normalizeFactoryUrl(factoryUrl);
  const fetchImpl = timed(deps.fetch ?? fetch);
  const methods: AuthDiscovery['methods'] = [];

  const protectedResource = await getJson(fetchImpl, `${url}/.well-known/oauth-protected-resource`);
  const pr = asRecord(protectedResource.body);
  const servers = Array.isArray(pr?.authorization_servers) ? pr!.authorization_servers : [];
  const issuerHint = str(servers[0]) ?? url;

  const asMeta = await getJson(fetchImpl, `${issuerHint.replace(/\/$/, '')}/.well-known/oauth-authorization-server`);
  const oidc = asMeta.status === 200 ? asMeta : await getJson(fetchImpl, `${issuerHint.replace(/\/$/, '')}/.well-known/openid-configuration`);
  const meta = asRecord(oidc.body) ?? {};
  const issuer = str(meta.issuer) ?? issuerHint.replace(/\/$/, '');

  const login = await getJson(fetchImpl, `${url}/login`);
  const answers = (status: number) => status === 200 || status === 302 || status === 401;
  const factoryLogin = answers(login.status);
  // The factory ends a sign-in on the host where it started only when it allows that host, else at its sign-in address.
  // Its cookie stays on the first host, so a sign-in that starts elsewhere can be lost. Start it at the sign-in address.
  const loginUrl = factoryLogin ? await signInAddress(fetchImpl, url, issuer, answers) : url;
  if (factoryLogin) methods.push('factory-login');

  const grants = Array.isArray(meta.grant_types_supported) ? meta.grant_types_supported.map(String) : [];
  const authorizationEndpoint = str(meta.authorization_endpoint);
  const tokenEndpoint = str(meta.token_endpoint);
  const deviceAuthorizationEndpoint = str(meta.device_authorization_endpoint);
  const registrationEndpoint = str(meta.registration_endpoint);

  if (authorizationEndpoint && tokenEndpoint) methods.push('oauth-pkce');
  if (deviceAuthorizationEndpoint || grants.includes(DEVICE_GRANT)) methods.push('device-code');

  if (!methods.length) throw new Error('could not discover how this factory authenticates');

  return {
    factoryUrl: url,
    issuer,
    methods,
    authorizationEndpoint,
    tokenEndpoint: tokenEndpoint ?? `${issuer}/token`,
    deviceAuthorizationEndpoint: deviceAuthorizationEndpoint ?? `${issuer}/device_authorization`,
    registrationEndpoint: registrationEndpoint ?? `${issuer}/api/v1/auth/register`,
    resource: `${issuer}/api`,
    factoryLogin,
    loginUrl,
  };
}

const b64url = (b: Buffer) => b.toString('base64url');
export const newVerifier = (): string => b64url(randomBytes(32));
export const challengeOf = (verifier: string): string => b64url(createHash('sha256').update(verifier).digest());

export async function startLoopback(): Promise<{ redirectUri: string; port: number; wait(state: string, timeoutMs: number): Promise<string>; close(): void }> {
  let timer: NodeJS.Timeout | undefined;
  let onResult: ((r: { code?: string; error?: string }) => void) | undefined;
  let expected = '';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || (u.pathname !== '/callback' && u.pathname !== '/')) {
      res.writeHead(404).end();
      return;
    }
    const state = u.searchParams.get('state') ?? u.searchParams.get('cli_state');
    if (!expected || state !== expected) {
      res.writeHead(400, { 'content-type': 'text/plain' }).end('This sign-in link is not for this session.');
      return;
    }
    const error = u.searchParams.get('error');
    const code = u.searchParams.get('code') ?? u.searchParams.get('cli_code');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><meta charset="utf-8"><title>Fleet installer</title><p>Signed in. You can close this tab.</p>');
    onResult?.(error ? { error } : { code: code ?? undefined });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    port,
    wait: (state, timeoutMs) => new Promise<string>((resolve, reject) => {
      expected = state;
      timer = setTimeout(() => reject(new Error('the sign-in was not completed in time')), timeoutMs);
      onResult = (r) => {
        clearTimeout(timer);
        if (r.error) reject(new Error(`the factory refused the sign-in (${r.error})`));
        else if (!r.code) reject(new Error('the factory returned no code'));
        else resolve(r.code);
      };
    }),
    close: () => { clearTimeout(timer); server.close(); },
  };
}

export const openBrowser = (url: string): Promise<void> => new Promise((resolve) => {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? undefined : 'xdg-open';
  if (!cmd) return resolve();
  execFile(cmd, [url], () => resolve());
});

async function registerClient(discovery: AuthDiscovery, redirectUri: string, grants: string[], fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(discovery.registrationEndpoint!, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'bcl-fleet-installer',
      redirect_uris: [redirectUri],
      grant_types: grants,
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  const body = asRecord(await res.json().catch(() => null));
  const id = str(body?.client_id);
  if (!res.ok || !id) throw new Error(`the factory refused client registration (HTTP ${res.status})`);
  return id;
}

async function factoryLoginPkce(discovery: AuthDiscovery, deps: AuthDeps): Promise<SessionRecord> {
  const fetchImpl = timed(deps.fetch ?? fetch);
  const loop = await startLoopback();
  try {
    const state = b64url(randomBytes(24));
    const verifier = newVerifier();
    const login = new URL('/login', discovery.loginUrl);
    login.search = new URLSearchParams({
      cli_port: String(loop.port),
      cli_state: state,
      cli_challenge: challengeOf(verifier),
    }).toString();
    (deps.say ?? (() => {}))(`Open ${login} to sign in.`);
    await (deps.openBrowser ?? openBrowser)(login.toString());
    const code = await loop.wait(state, deps.timeoutMs ?? 5 * 60 * 1000);
    const r = await fetchImpl(`${discovery.factoryUrl}/api/v1/auth/cli/token`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, verifier }),
    });
    const body = asRecord(await r.json().catch(() => null));
    const secret = str(body?.secret) ?? str(body?.access_token);
    if (!r.ok || !secret) throw new Error(`the factory refused the sign-in (HTTP ${r.status})`);
    return { factory: discovery.factoryUrl, method: 'factory-login', token: secret };
  } finally {
    loop.close();
  }
}

async function oauthPkce(discovery: AuthDiscovery, deps: AuthDeps): Promise<SessionRecord> {
  const fetchImpl = timed(deps.fetch ?? fetch);
  const loop = await startLoopback();
  try {
    const clientId = await registerClient(discovery, loop.redirectUri, ['authorization_code', 'refresh_token'], fetchImpl);
    const state = b64url(randomBytes(24));
    const verifier = newVerifier();
    const auth = new URL(discovery.authorizationEndpoint!);
    auth.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: loop.redirectUri,
      state,
      code_challenge: challengeOf(verifier),
      code_challenge_method: 'S256',
      resource: discovery.resource,
    }).toString();
    (deps.say ?? (() => {}))(`Open ${auth} to sign in.`);
    await (deps.openBrowser ?? openBrowser)(auth.toString());
    const code = await loop.wait(state, deps.timeoutMs ?? 5 * 60 * 1000);
    const tokenRes = await fetchImpl(discovery.tokenEndpoint!, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: loop.redirectUri,
        code_verifier: verifier,
        resource: discovery.resource,
      }).toString(),
    });
    const body = asRecord(await tokenRes.json().catch(() => null));
    const token = str(body?.access_token);
    if (!tokenRes.ok || !token) throw new Error(`the factory refused the token exchange (HTTP ${tokenRes.status})`);
    return { factory: discovery.factoryUrl, method: 'oauth-pkce', token };
  } finally {
    loop.close();
  }
}

async function deviceCode(discovery: AuthDiscovery, deps: AuthDeps): Promise<SessionRecord> {
  const fetchImpl = timed(deps.fetch ?? fetch);
  const clientId = await registerClient(discovery, 'http://127.0.0.1/callback', [DEVICE_GRANT, 'refresh_token'], fetchImpl);
  const start = await fetchImpl(discovery.deviceAuthorizationEndpoint!, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: clientId, resource: discovery.resource }).toString(),
  });
  const started = asRecord(await start.json().catch(() => null));
  const device = str(started?.device_code);
  const user = str(started?.user_code);
  const verify = str(started?.verification_uri_complete) ?? str(started?.verification_uri);
  if (!start.ok || !device || !user || !verify) throw new Error(`the factory refused device authorization (HTTP ${start.status})`);
  (deps.say ?? (() => {}))(`Sign in at ${verify} and enter code ${user}.`);
  const interval = Math.max(1, Number(started?.interval) || 5) * 1000;
  const deadline = (deps.now ?? Date.now)() + (Number(started?.expires_in) || 600) * 1000;
  const poll = deps.pollMs ?? interval;
  while ((deps.now ?? Date.now)() < deadline) {
    await new Promise((r) => setTimeout(r, poll));
    const tokenRes = await fetchImpl(discovery.tokenEndpoint!, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: device, client_id: clientId }).toString(),
    });
    const body = asRecord(await tokenRes.json().catch(() => null));
    if (tokenRes.ok && str(body?.access_token)) {
      return { factory: discovery.factoryUrl, method: 'device-code', token: str(body!.access_token)! };
    }
    const err = str(body?.error);
    if (err === 'authorization_pending' || err === 'slow_down') continue;
    throw new Error(`device sign-in failed (${err ?? tokenRes.status})`);
  }
  throw new Error('device sign-in expired');
}

export async function signIn(discovery: AuthDiscovery, method: AuthMethod | undefined, deps: AuthDeps = {}): Promise<SessionRecord> {
  const existing = loadSession(discovery.factoryUrl, deps.env);
  if (existing?.token) return existing;

  const wantDevice = method === 'device' || (method !== 'pkce' && !discovery.methods.includes('factory-login') && !discovery.methods.includes('oauth-pkce'));
  let session: SessionRecord;
  if (wantDevice) {
    if (!discovery.methods.includes('device-code')) throw new Error('this factory does not offer device-code sign-in');
    session = await deviceCode(discovery, deps);
  } else if (discovery.factoryLogin) {
    session = await factoryLoginPkce(discovery, deps);
  } else if (discovery.methods.includes('oauth-pkce')) {
    session = await oauthPkce(discovery, deps);
  } else {
    throw new Error('this factory offers neither browser sign-in nor device code');
  }
  saveSession(session, deps.env);
  return session;
}

export function bearer(session: SessionRecord): { name: string; value: string } {
  return { name: 'authorization', value: `Bearer ${session.token}` };
}
