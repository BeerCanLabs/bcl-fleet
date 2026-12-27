// The running portal checks unfinished factory runs by itself (docs/flow-handoff.md, section 7). The factory is a local fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { FileProductRegistry } from '../src/registry/product.ts';

test('the portal stores a finished Archie run and Flo run with nobody signed in', { timeout: 60_000 }, async () => {
  const example = JSON.parse(readFileSync(new URL('../../skills/intent-map/examples/webhook-delivery.json', import.meta.url), 'utf8'));
  const f = createServer((req, res) => {
    const id = req.url!.split('/').pop();
    if (req.headers.authorization !== 'Bearer svc') { res.writeHead(401); return res.end(); }
    const run = id === 'run-a' ? { state: 'DONE', result: '```json\n' + JSON.stringify(example) + '\n```' } : id === 'run-b' ? { state: 'DONE', result: 'Built.' } : null;
    res.writeHead(run ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(run));
  });
  await new Promise<void>((r) => f.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'wired-'));
  const reg = new FileProductRegistry(dir);
  const p = await reg.register({ name: 'Shop', repos: ['o/shop'], techLead: 'user:a', pm: 'user:a' }, 10);
  await reg.recordFlowRun(p.productId, { runId: 'run-b', state: 'running', progress: 'x', startedBy: 'user:a' });
  const now = new Date().toISOString();
  writeFileSync(join(dir, 'archie-runs.json'), JSON.stringify({ runs: [{ sessionId: 's', productId: p.productId, submittedBy: 'user:a', runner: 'factory', archieAgentId: 'x', runId: 'run-a', state: 'running', progress: 'x', submittedAt: now, updatedAt: now }] }));
  const port = await new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const child = spawn(process.execPath, [new URL('../src/server.ts', import.meta.url).pathname], { cwd: dir, env: { ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_PUBLIC_URL: `http://127.0.0.1:${port}`, PORTAL_FACTORY_URL: `http://127.0.0.1:${(f.address() as AddressInfo).port}`, PORTAL_FACTORY_SERVICE_TOKEN: 'svc', PORTAL_RUN_CHECK_SECONDS: '1', BCL_INTENT_MAP_UPDATE: 'off' } });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const read = (file: string) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const done = () => read('archie-runs.json').runs[0].state !== 'running' && read('products.json').products[0].flowRun.state !== 'running';
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 200));
  child.kill();
  f.close();
  const run = read('archie-runs.json').runs[0];
  assert.equal(run.state, 'succeeded', log + JSON.stringify(run));
  assert.equal(run.draftRevision, 1);
  assert.equal(read('products.json').products[0].flowRun.state, 'succeeded');
  assert.match(log, /Run checks: every 1 seconds, reading runs with the service credential/);
});
