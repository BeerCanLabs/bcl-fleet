import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discoverAuth, signIn } from '../src/auth.ts';
import { tempHome, withFactory } from './helpers.ts';

test('discovers factory login, PKCE and device code', async () => {
  await withFactory({}, async (factory) => {
    const d = await discoverAuth(factory.url);
    assert.ok(d.methods.includes('factory-login'));
    assert.ok(d.methods.includes('oauth-pkce'));
    assert.ok(d.methods.includes('device-code'));
    assert.equal(d.issuer, factory.url);
  });
});

test('browser sign-in uses the factory login loopback', async () => {
  await withFactory({}, async (factory) => {
    const home = tempHome();
    const d = await discoverAuth(factory.url);
    const session = await signIn(d, 'pkce', {
      env: { BCL_FLEET_HOME: home },
      openBrowser: async (url) => { await fetch(url, { redirect: 'follow' }); },
      timeoutMs: 5000,
    });
    assert.equal(session.method, 'factory-login');
    assert.equal(session.token, 'test-token');
  });
});

test('device-code sign-in polls until the factory issues a token', async () => {
  await withFactory({}, async (factory) => {
    const home = tempHome();
    const d = await discoverAuth(factory.url);
    const notes: string[] = [];
    const session = await signIn(d, 'device', {
      env: { BCL_FLEET_HOME: home },
      say: (t) => notes.push(t),
      pollMs: 10,
      timeoutMs: 5000,
    });
    assert.equal(session.method, 'device-code');
    assert.equal(session.token, 'test-token');
    assert.ok(notes.some((n) => n.includes('ABCD-EFGH')));
  });
});

/** A factory with its API on one address and its sign-in on another, as behind two host names. */
function twoAddresses(factoryUrl: string, signInUrl: string, signInHasLogin: boolean): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    if (url === `${factoryUrl}/.well-known/oauth-protected-resource`) return Response.json({ authorization_servers: [signInUrl] });
    if (url === `${signInUrl}/login` && !signInHasLogin) return Response.json({ error: 'not_found' }, { status: 404 });
    return fetch(input, init);
  };
}

test('browser sign-in starts at the sign-in address, where the factory ends it', async () => {
  await withFactory({}, async (api) => withFactory({}, async (auth) => {
    const d = await discoverAuth(api.url, { fetch: twoAddresses(api.url, auth.url, true) });
    let opened = '';
    const session = await signIn(d, undefined, {
      env: { BCL_FLEET_HOME: tempHome() },
      openBrowser: async (url) => { opened = url; await fetch(url); },
      timeoutMs: 5000,
    });
    assert.equal(new URL(opened).origin, auth.url);
    assert.equal(session.factory, api.url, 'the sign-in is saved for the factory URL the person gave');
  }));
});

test('browser sign-in stays at the factory URL when the sign-in address has no login page', async () => {
  await withFactory({}, async (api) => withFactory({}, async (auth) => {
    const d = await discoverAuth(api.url, { fetch: twoAddresses(api.url, auth.url, false) });
    assert.equal(d.loginUrl, api.url);
  }));
});
