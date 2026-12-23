// Review of #126: an agent list answer that is not a list is unknown, not missing; read failures other than
// 401/403 do not blame permissions; --verify keeps its exit code; the older "Healthy." line does not contradict
// the new section.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runFleet } from '../src/command.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';
import { requestBody } from '../src/factory.ts';

type Answer = { status: number; body: unknown };

async function scenario(fn: (s: { url: string; factory: FakeFactory; ctx: ReturnType<typeof ctxFor>; setList: (a: Answer | undefined) => void }) => Promise<void>) {
  await withFactory({}, async (factory) => {
    let list: Answer | undefined;
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (list && req.method === 'GET' && (req.url ?? '').split('?')[0] === '/api/v1/registry/agents') {
        res.writeHead(list.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(list.body));
        return;
      }
      const up = await fetch(`${factory.url}${req.url}`, {
        method: req.method,
        headers: { authorization: String(req.headers.authorization ?? ''), ...(chunks.length ? { 'content-type': String(req.headers['content-type'] ?? 'application/json') } : {}) },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      res.writeHead(up.status, { 'content-type': up.headers.get('content-type') ?? 'application/json' });
      res.end(await up.text());
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const ctx = ctxFor(factory, url);
    try {
      await runFleet(['install', '--url', url, '--yes'], captureIo().io, ctx);
      // The install chooses no model; guided setup does. The fake stands in for that here.
      factory.chooseModels();
      await fn({ url, factory, ctx, setList: (a) => { list = a; } });
    } finally { proxy.close(); }
  });
}

function ctxFor(factory: FakeFactory, url: string) {
  return {
    env: { BCL_FLEET_HOME: tempHome() },
    request: async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${url}${path}`, {
        method, headers: { authorization: 'Bearer test-token', ...requestBody(body).headers },
        body: requestBody(body).body,
      });
      const text = await res.text();
      let b: unknown = null;
      try { b = text ? JSON.parse(text) : null; } catch { b = text; }
      return { status: res.status, body: b };
    },
    factory,
  };
}

for (const shape of [{ error: 'unexpected' }, 'nope', { agents: 'x' }]) {
  test(`status reports unknown, not missing, when the agent list answers ${JSON.stringify(shape)}`, async () => {
    await scenario(async ({ url, factory, ctx, setList }) => {
      setList({ status: 200, body: shape });
      factory.requests.length = 0;
      const cap = captureIo();
      const code = await runFleet(['status', '--url', url, '--json'], cap.io, ctx);
      const ar = JSON.parse(cap.stdout).agentsRunning;
      assert.equal(ar.agents.length, 6);
      assert.ok(ar.agents.every((a: { result: string }) => a.result === 'unknown'), cap.stdout);
      assert.match(ar.agents[0].reason, /not an agent list/);
      assert.equal(ar.listRead, false);
      assert.equal(code, 3);
      assert.equal(factory.requests.filter((r) => r.path.endsWith('/wake')).length, 0);
    });
  });
}

test('status accepts the { agents: [...] } list shape', async () => {
  await scenario(async ({ url, ctx, setList }) => {
    setList({ status: 200, body: { agents: ['flow', 'cody', 'rev', 'archie', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' })) } });
    const cap = captureIo();
    const code = await runFleet(['status', '--url', url, '--json'], cap.io, ctx);
    assert.ok(JSON.parse(cap.stdout).agentsRunning.agents.every((a: { result: string }) => a.result === 'ok'), cap.stdout);
    assert.equal(JSON.parse(cap.stdout).agentsRunning.allOk, true); void code; // exit code also depends on the Finley check, and this list override leaves Finley out
  });
});

test('a 500 reading the agent list is unknown and does not blame permissions; a 403 does', async () => {
  await scenario(async ({ url, ctx, setList }) => {
    setList({ status: 500, body: { error: 'internal' } });
    let cap = captureIo();
    await runFleet(['status', '--url', url], cap.io, ctx);
    assert.match(cap.stdout, /unknown .*HTTP 500/);
    assert.doesNotMatch(cap.stdout.slice(cap.stdout.indexOf('Fleet agents running, with a model')), /may not be allowed/);
    setList({ status: 403, body: { error: 'forbidden' } });
    cap = captureIo();
    await runFleet(['status', '--url', url], cap.io, ctx);
    assert.match(cap.stdout, /unknown .*HTTP 403.*may not be allowed to read agents/);
  });
});

test('the older status section does not say Healthy when an agent is paused', async () => {
  await scenario(async ({ url, factory, ctx }) => {
    factory.agents.get('acme-rev')!.state = 'PAUSED';
    const cap = captureIo();
    const code = await runFleet(['status', '--url', url], cap.io, ctx);
    assert.doesNotMatch(cap.stdout, /\nHealthy\./);
    assert.match(cap.stdout, /Not healthy: see "Fleet agents running" below\./);
    assert.equal(code, 3);
    factory.agents.get('acme-rev')!.state = 'SLEEPING';
    const ok = captureIo();
    assert.equal(await runFleet(['status', '--url', url], ok.io, ctx), 0);
    assert.match(ok.stdout, /\nHealthy\./);
  });
});

test('status --verify keeps its exit code when an agent is paused, and its heading does not claim no agent was woken', async () => {
  await scenario(async ({ url, factory, ctx }) => {
    factory.agents.get('acme-rev')!.state = 'PAUSED';
    const cap = captureIo();
    const code = await runFleet(['status', '--url', url, '--verify', '--yes'], cap.io, ctx);
    assert.match(cap.stdout, /Verification passed\./);
    assert.match(cap.stdout, /attention\s+Rev .*state PAUSED/);
    assert.match(cap.stdout, /this section wakes no agent/);
    assert.doesNotMatch(cap.stdout, /reports them; no agent is woken/);
    assert.equal(code, 0, cap.stdout);
  });
});
