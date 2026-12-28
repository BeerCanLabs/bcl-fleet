// Tests that run at the same time never get the same port (test/helpers/free-port.ts), and the local cloud keeps to its own range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claims, freePort } from './helpers/free-port.ts';
import { freePort as localCloudPort } from '../../thanos/src/local.ts';

const helper = fileURLToPath(new URL('./helpers/free-port.ts', import.meta.url));

test('processes that run at the same time each get ports of their own', { timeout: 60_000 }, async () => {
  // Each asks for many, says which, and stays until all have answered.
  const code = 'const { freePort } = await import(process.argv[1]); const out = []; for (let i = 0; i < 200; i++) out.push(await freePort());'
    + 'console.log(JSON.stringify(out)); process.stdin.resume(); process.stdin.on("end", () => process.exit());';
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', code, helper], { stdio: ['pipe', 'pipe', 'inherit'] }));
  let ports: number[];
  try {
    ports = (await Promise.all(children.map(async (c) => {
      const [said] = await Promise.race([once(c.stdout, 'data'), once(c, 'exit').then(([code]) => { throw new Error(`ended early (${code})`); })]);
      return JSON.parse(String(said)) as number[];
    }))).flat();
  } finally {
    await Promise.all(children.map((c) => { c.stdin.end(); return c.exitCode ?? once(c, 'exit'); }));
  }
  assert.equal(ports.length, 1200);
  assert.equal(new Set(ports).size, 1200, 'no port twice');
  assert.ok(ports.every((p) => p >= 11_000 && p < 20_000));
});

test('the test helper passes over a port something listens on', async (t) => {
  const taken = await freePort();
  const s = createServer().listen(taken, '127.0.0.1');
  await once(s, 'listening');
  try {
    // Without its claim, only the look at the port itself can tell that it is in use. The helper starts at that port.
    unlinkSync(join(claims, String(taken)));
    t.mock.method(Math, 'random', () => (taken - 11_000 + 0.5) / 9_000);
    assert.notEqual(await freePort(), taken);
  } finally { s.close(); }
});

test('the local cloud passes over a port something listens on', async () => {
  const taken = await localCloudPort();
  assert.ok(taken >= 20_000 && taken < 30_000, `${taken}`);
  const s = createServer().listen(taken, '127.0.0.1');
  await once(s, 'listening');
  try {
    const next = await localCloudPort();
    const offers = [taken, taken, next];
    assert.equal(await localCloudPort(() => offers.shift()!), next);
    assert.equal(offers.length, 0, 'it asked again each time the port was in use');
  } finally { s.close(); }
});
