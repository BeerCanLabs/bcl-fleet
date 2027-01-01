// No answer of the portal has a status whose body a proxy in front of the factory replaces: the reason would be lost.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AccessLayerError } from '../../access/errors.ts';
import { sentStatus, whyStatus } from '../src/answer-status.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';

test('a reason that only time puts right is 503, any other 409', () => {
  for (const r of ['the factory did not answer', 'The factory could not start Flo (HTTP 500).', 'another portal is setting it up now; look again in a moment', 'the settings of acme-flow could not be read from the factory']) assert.equal(whyStatus(r), 503, r);
  for (const r of ['acme-flow has no webhook on the factory yet.', 'the settings of acme-flow could not be read from the factory (HTTP 403)', '', undefined]) assert.equal(whyStatus(r), 409, r);
  assert.deepEqual([502, 504, 500, 503, 409, 200].map(sentStatus), [503, 503, 500, 503, 409, 200]);
});

test('an error that carries 502 or 504 is answered as 503, with its reason', async (t) => {
  let status = 502;
  const registry = new InMemoryProductRegistry();
  registry.list = async () => { throw new AccessLayerError('github_timeout', 'GitHub did not answer.', status); };
  const server = createPortal({ registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'user:pat' });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const signIn = await fetch(`${base}/auth/login`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ principal: 'user:pat' }) });
  const cookie = signIn.headers.get('set-cookie')?.split(';')[0] ?? '';
  for (status of [502, 504]) {
    const r = await fetch(`${base}/portal-api/products`, { headers: { cookie } });
    assert.equal(r.status, 503);
    assert.match(await r.text(), /GitHub did not answer/);
  }
});

test('no code of the portal answers 502 or 504', () => {
  const src = join(import.meta.dirname, '../src');
  const found = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(ts|js)$/.test(f) && !/answer-status\.ts$/.test(f)).flatMap((f) =>
    readFileSync(join(src, f), 'utf8').split('\n').filter((l) => /\b50[24]\b/.test(l)).map((l) => `${f}: ${l.trim()}`));
  // What the factory answered is read there, not sent on.
  assert.deepEqual(found.map((l) => l.split(':')[0]), ['setup/start-attempts.ts'], found.join('\n'));
});
