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
