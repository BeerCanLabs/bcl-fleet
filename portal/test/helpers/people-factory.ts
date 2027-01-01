// A factory's sign-in for tests where several people sign in, each with their own roles. No real factory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cookieOf } from './fake-factory.ts';

export async function peopleFactory(answer: (method: string, path: string, body: unknown, who: string) => [number, unknown] | undefined | Promise<[number, unknown] | undefined> = () => undefined) {
  const people = new Map<string, { actor: string; roles: string[] }>();
  const codes = new Map<string, string>();
  const state = { actor: 'user:ana.po', roles: [] as string[], down: false, revoked: [] as string[], asked: 0, /** What a renewal answers; it gives the last one who signed in. */ renews: 400 };
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: `${base}/api`, authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, revocation_endpoint: `${base}/revoke` });
    if (url.pathname === '/register') return json(201, { client_id: 'portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      const code = `code-${++n}`;
      codes.set(code, url.searchParams.get('code_challenge')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    const form = new URLSearchParams(raw);
    if (url.pathname === '/token' && form.get('grant_type') === 'refresh_token' && state.renews !== 400) {
      if (state.renews !== 200) return json(state.renews, { error: 'server_error' });
      const token = `factory-token-${++n}`;
      people.set(token, { actor: state.actor, roles: [...state.roles] });
      return json(200, { access_token: token, refresh_token: `factory-refresh-${n}`, expires_in: 36_000 });
    }
    if (url.pathname === '/token') {
      if (codes.get(form.get('code') ?? '') !== createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')) return json(400, {});
      const token = `factory-token-${++n}`;
      people.set(token, { actor: state.actor, roles: [...state.roles] });
      return json(200, { access_token: token, refresh_token: `factory-refresh-${n}`, expires_in: 36_000 });
    }
    if (url.pathname === '/revoke') { state.revoked.push(form.get('token') ?? ''); people.delete(form.get('token') ?? ''); return json(200, {}); }
    if (state.down) return void req.socket.destroy();
    const who = people.get(String(req.headers.authorization ?? '').replace('Bearer ', ''));
    if (url.pathname === '/api/v1/whoami') { state.asked += 1; return who ? json(200, who) : json(401, {}); }
    if (!who) return json(401, {});
    const said = await answer(req.method ?? '', url.pathname + url.search, raw ? JSON.parse(raw) : {}, who.actor);
    return said ? json(...said) : json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const signIn = async (base: string, actor: string, roles: string[] = [], returnTo = '/ui/products'): Promise<{ cookie: string; to: string }> => {
    Object.assign(state, { actor, roles });
    const start = await fetch(`${base}/auth/factory/start?returnTo=${encodeURIComponent(returnTo)}`, { redirect: 'manual' });
    const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
    const cb = new URL(auth.headers.get('location')!);
    const back = await fetch(new URL(base).origin + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: cookieOf(start, 'portal_login') } });
    const cookie = cookieOf(back, 'portal_session');
    assert.ok(cookie, 'signed in');
    return { cookie, to: back.headers.get('location') ?? '' };
  };
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, people, state, signIn, close: () => { server.closeAllConnections(); server.close(); } };
}
