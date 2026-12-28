// GA gap 4: a GitHub App installations read the factory refuses or cannot answer is could not be confirmed, not
// "no GitHub App is configured" (docs/it/install-path.md, "A GitHub App read the factory refuses or cannot answer").
// Local factory fake, a local proxy in front of it, and fake tokens only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { tempHome, withFactory, captureIo } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';

const ROLES = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'] as const;

function env(extra: Record<string, string> = {}) {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(home, 'no-deployments'), ...extra };
}

async function run(args: string[], e: NodeJS.ProcessEnv) {
  const io = captureIo();
  const code = await runFleet(args, io.io, { env: e });
  return { code, out: io.stdout + io.stderr };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const result = await installFleet({ factoryUrl: url, token: 'test-token', env: e, io: { say: (x) => lines.push(x), err: (x) => lines.push(x) } });
  return { code: result.code, out: lines.join('\n') };
}

async function installed(f: FakeFactory, e: NodeJS.ProcessEnv, url = f.url) {
  const first = await oneCommand(url, e);
  assert.equal(first.code, 4, first.out);
  for (const r of ROLES) f.grantApp(`acme-${r}`, ['acme/web'], []);
  f.chooseModels();
}

interface Proxy { url: string; answer: number | 'drop' | null; only?: string; server: Server; seen: string[] }

/** A local proxy in front of the fake. When `answer` is set, installations reads get that status (or the connection is dropped). */
async function proxyFor(f: FakeFactory): Promise<Proxy> {
  const p: Proxy = { url: '', answer: null, server: undefined as unknown as Server, seen: [] };
  p.server = createServer(async (req, res) => {
    const path = req.url ?? '';
    p.seen.push(`${req.method} ${path}`);
    if (p.answer !== null && /github-app\/installations$/.test(path) && (!p.only || path.includes(`/agents/${p.only}/`))) {
      if (p.answer === 'drop') { req.socket.destroy(); return; }
      res.writeHead(p.answer, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'refused' }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host') headers[k] = v;
    try {
      const up = await fetch(f.url + path, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks), redirect: 'manual' });
      const body = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, { 'content-type': 'application/json' });
      res.end(body);
    } catch (err) {
      // Said at once: a request that is never answered keeps the command waiting for minutes.
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `the test proxy could not reach the fake factory: ${String((err as Error).cause ?? err)}` }));
    }
  });
  await new Promise<void>((r) => p.server.listen(0, '127.0.0.1', () => r()));
  p.url = `http://127.0.0.1:${(p.server.address() as { port: number }).port}`;
  return p;
}

async function closeProxy(p: Proxy) {
  await new Promise<void>((r) => { p.server.close(() => r()); p.server.closeAllConnections(); });
}

for (const status of [403, 500, 401] as const) {
  test(`status: an installations read answered ${status} is could not be confirmed, not "no GitHub App is configured", exit 0`, async () => {
    await withFactory({ realKeymasterShapes: true }, async (f) => {
      const e = env();
      const p = await proxyFor(f);
      await installed(f, e, p.url);
      try {
        p.answer = status;
        const st = await run(['status', '--url', p.url], e);
        assert.equal(st.code, 0, st.out);
        for (const r of ROLES) {
          assert.match(st.out, new RegExp(`unknown\\s+acme-${r}: the factory did not report the GitHub App \\(HTTP ${status}(, refused)?\\), so whether it is configured could not be confirmed`));
        }
        assert.doesNotMatch(st.out, /no GitHub App is configured/);
        assert.match(st.out, /6 GitHub App\(s\) that could not be confirmed/);
        const js = await run(['status', '--url', p.url, '--json'], e);
        assert.equal(js.code, 0, js.out);
        const payload = JSON.parse(js.out.slice(js.out.indexOf('\n{') + 1, js.out.lastIndexOf('}') + 1));
        assert.equal(payload.githubAppPermissions.find((c: { id: string }) => c.id === 'acme-cody').state, 'read-unconfirmed');
      } finally { await closeProxy(p); }
    });
  });
}

test('status: one refused read names only that agent; the others keep their result', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    const p = await proxyFor(f);
    await installed(f, e, p.url);
    try {
      p.answer = 403; p.only = 'acme-rev';
      const st = await run(['status', '--url', p.url], e);
      assert.equal(st.code, 0, st.out);
      assert.match(st.out, /unknown\s+acme-rev: the factory did not report the GitHub App \(HTTP 403, refused\)/);
      assert.match(st.out, /ok\s+acme-cody: GitHub App has its minimum permissions/);
      assert.match(st.out, /1 GitHub App\(s\) that could not be confirmed/);
    } finally { await closeProxy(p); }
  });
});

test('upgrade --plan-only and node fleet/cli.ts: a refused read is not listed as "create the GitHub App"', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    const p = await proxyFor(f);
    await installed(f, e, p.url);
    try {
      p.answer = 403;
      const writes = f.writes.length;
      const plan = await run(['upgrade', '--url', p.url, '--plan-only'], e);
      assert.equal(plan.code, 0, plan.out);
      assert.doesNotMatch(plan.out, /create the GitHub App/);
      assert.match(plan.out, /read acme-flow's GitHub App again: the factory did not report it \(HTTP 403, refused\), so whether it exists is not known/);
      assert.match(plan.out, /unknown\s+acme-thanos: the factory did not report the GitHub App/);
      const again = await oneCommand(p.url, e);
      assert.doesNotMatch(again.out, /create the GitHub App/);
      assert.match(again.out, /read acme-cody's GitHub App again/);
      assert.equal(f.writes.filter((w) => /github/.test(w.path)).length, 0);
      assert.ok(f.writes.length >= writes);
    } finally { await closeProxy(p); }
  });
});

test('an app that is really not configured still says "no GitHub App is configured" and keeps the create step', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    f.agents.get('acme-cody')!.app = undefined;
    const st = await run(['status', '--url', f.url], e);
    assert.match(st.out, /none\s+acme-cody: no GitHub App is configured/);
    assert.doesNotMatch(st.out, /could not be confirmed, because the factory did not report them/);
    const plan = await run(['upgrade', '--url', f.url, '--plan-only'], e);
    assert.match(plan.out, /create the GitHub App for acme-cody/);
  });
});

test('legacy shapes: a 404 for an agent that is on the factory is still "no GitHub App is configured"', async () => {
  await withFactory({ realKeymasterShapes: false }, async (f) => {
    const e = env();
    await installed(f, e);
    f.agents.get('acme-tessa')!.app = undefined;
    const st = await run(['status', '--url', f.url], e);
    assert.match(st.out, /none\s+acme-tessa: no GitHub App is configured/);
    assert.doesNotMatch(st.out, /acme-tessa: the factory did not report the GitHub App/);
  });
});

test('a 404 while the agent could not be found on the factory is could not be confirmed', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    f.agents.delete('acme-tessa');
    const st = await run(['status', '--url', f.url], e);
    assert.match(st.out, /unknown\s+acme-tessa: the factory did not report the GitHub App \(HTTP 404, and the agent was not found on the factory\)/);
    assert.doesNotMatch(st.out, /acme-tessa: no GitHub App is configured/);
  });
});

test('an installations read whose connection is dropped is could not be confirmed', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    const p = await proxyFor(f);
    await installed(f, e, p.url);
    try {
      p.answer = 'drop';
      const st = await run(['status', '--url', p.url], e);
      assert.match(st.out, /unknown\s+acme-flow: the factory did not report the GitHub App \(the factory did not answer\)/);
      assert.doesNotMatch(st.out, /no GitHub App is configured/);
    } finally { await closeProxy(p); }
  });
});

// Review of #150: on a first install the agents are not on the factory yet, and install creates them.
for (const shapes of [true, false]) {
  test('review of #150: a first install with every read allowed keeps "create the GitHub App" (real Keymaster shapes: ' + shapes + ')', async () => {
    await withFactory({ realKeymasterShapes: shapes }, async (f) => {
      const e = env();
      const first = await oneCommand(f.url, e);
      assert.equal(first.code, 4, first.out);
      for (const r of ROLES) assert.match(first.out, new RegExp('- create the GitHub App for acme-' + r));
      assert.doesNotMatch(first.out, /GitHub App again/);
      assert.match(first.out, /none\s+acme-flow: no GitHub App is configured/);
      assert.doesNotMatch(first.out, /could not be confirmed, because the factory did not report them/);
    });
  });

  test('review of #150: a first installer-cli install with every read allowed keeps "create the GitHub App" (real Keymaster shapes: ' + shapes + ')', async () => {
    await withFactory({ realKeymasterShapes: shapes }, async (f) => {
      const e = env();
      const first = await run(['install', '--url', f.url, '--yes'], e);
      assert.equal(first.code, 4, first.out);
      for (const r of ROLES) assert.match(first.out, new RegExp('needs\\s+github-app\\s+acme-' + r + '\\s+create the GitHub App for acme-' + r));
      assert.doesNotMatch(first.out, /GitHub App again/);
      assert.match(first.out, /none\s+acme-thanos: no GitHub App is configured/);
    });
  });
}

test('review of #150: upgrade that recreates an agent the factory answered is not there keeps "create the GitHub App" for it', async () => {
  await withFactory({ realKeymasterShapes: true }, async (f) => {
    const e = env();
    await installed(f, e);
    f.agents.delete('acme-tessa');
    const st = await run(['status', '--url', f.url], e);
    assert.match(st.out, /unknown\s+acme-tessa: the factory did not report the GitHub App \(HTTP 404, and the agent was not found on the factory\)/);
    const plan = await run(['upgrade', '--url', f.url, '--plan-only'], e);
    assert.match(plan.out, /create the GitHub App for acme-tessa/);
    assert.doesNotMatch(plan.out, /acme-tessa's GitHub App again/);
  });
});
