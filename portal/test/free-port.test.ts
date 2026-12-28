// Tests that run at the same time never get the same port (test/helpers/free-port.ts), and the local cloud keeps to its own range.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { freePort } from './helpers/free-port.ts';
import { freePort as localCloudPort } from '../../thanos/src/local.ts';

const helper = fileURLToPath(new URL('./helpers/free-port.ts', import.meta.url));

test('processes that run at the same time each get ports of their own', async () => {
  // Each asks for many, says which, and stays until all have answered.
  const code = 'const { freePort } = await import(process.argv[1]); const out = []; for (let i = 0; i < 200; i++) out.push(await freePort());'
    + 'console.log(JSON.stringify(out)); process.stdin.resume(); process.stdin.on("end", () => process.exit());';
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', code, helper], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const ports = (await Promise.all(children.map(async (c) => JSON.parse(String((await once(c.stdout, 'data'))[0])) as number[]))).flat();
  for (const c of children) c.stdin.end();
  await Promise.all(children.map((c) => once(c, 'exit')));
  assert.equal(ports.length, 1200);
  assert.equal(new Set(ports).size, 1200, 'no port twice');
  assert.ok(ports.every((p) => p >= 11_000 && p < 20_000));
});

test('a port something listens on is not given out, by either', async () => {
  for (const [ask, low, high] of [[freePort, 11_000, 20_000], [localCloudPort, 20_000, 30_000]] as const) {
    const taken = await ask();
    assert.ok(taken >= low && taken < high, `${taken}`);
    const s = createServer().listen(taken, '127.0.0.1');
    await once(s, 'listening');
    try {
      for (let i = 0; i < 50; i++) assert.notEqual(await ask(), taken);
    } finally { s.close(); }
  }
});
