import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { installFleet } from '../install.ts';
import { run } from '../cli.ts';
import { adopterVisibleHits } from '../adopter-visible.ts';

interface FakeAgent { id: string; name: string }

async function withFactory(
  opts: { admin?: boolean; agents?: FakeAgent[]; company?: string },
  fn: (url: string, state: { agents: FakeAgent[]; created: FakeAgent[]; renamed: Array<{ id: string; name: string }>; juror: { id: string; name: string } | null }) => Promise<void>,
) {
  const state = {
    agents: [...(opts.agents ?? [])],
    created: [] as FakeAgent[],
    renamed: [] as Array<{ id: string; name: string }>,
    juror: null as { id: string; name: string } | null,
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/oauth-protected-resource') return send(200, { authorization_servers: [] });
    if (url.pathname === '/api/v1/whoami') return send(200, { actor: 'user:admin', company: opts.company ?? 'acme' });
    if (url.pathname === '/api/v1/authz/check') return send(200, { allowed: opts.admin !== false });
    if (url.pathname === '/api/v1/registry/agents' && req.method === 'GET') return send(200, state.agents);
    if (url.pathname === '/api/v1/agents' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw) as FakeAgent;
        if (state.agents.some((a) => a.id === body.id)) return send(409, { error: 'exists' });
        state.agents.push({ id: body.id, name: body.name });
        state.created.push({ id: body.id, name: body.name });
        send(201, body);
      });
      return;
    }
    const rename = /^\/api\/v1\/agents\/([^/]+)\/name$/.exec(url.pathname);
    if (rename && req.method === 'PUT') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const id = decodeURIComponent(rename[1]!);
        const body = JSON.parse(raw) as { name: string };
        const agent = state.agents.find((a) => a.id === id);
        if (!agent) return send(404, { error: 'missing' });
        agent.name = body.name;
        state.renamed.push({ id, name: body.name });
        send(200, { id, name: body.name });
      });
      return;
    }
    if (url.pathname === '/api/v1/registry/subagents' && req.method === 'POST') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        state.juror = JSON.parse(raw) as { id: string; name: string };
        send(201, state.juror);
      });
      return;
    }
    send(404, { error: 'not_found' });
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
  try {
    await fn(`http://127.0.0.1:${port}`, state);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('one command installs seven display-named agents with a held admin token', async () => {
  await withFactory({}, async (url, state) => {
    const lines: string[] = [];
    const result = await installFleet({
      factoryUrl: url,
      token: 'test-admin-token',
      io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
    });
    assert.equal(result.company, 'acme');
    assert.equal(state.created.length, 7);
    assert.deepEqual(state.created.map((a) => a.name), [
      'Flow (Fleet Scrum Master)',
      'Archie (Fleet Architect)',
      'Cody (Fleet Software Engineer)',
      'Rev (Fleet Code Reviewer)',
      'Tessa (Fleet QA Engineer)',
      'Thanos (Fleet CloudOps)',
      'Finley (Fleet FinOps)',
    ]);
    assert.equal(state.juror?.id, 'acme-juror');
    const out = lines.join('\n');
    assert.equal(adopterVisibleHits(out).length, 0);
    assert.match(out, /Flow \(Fleet Scrum Master\)/);
    assert.match(out, /Finley \(Fleet FinOps\)/);
  });
});

test('existing deployment is renamed; a bound FinOps agent is left alone', async () => {
  await withFactory({
    agents: [
      { id: 'acme-conductor', name: 'Old Flow' },
      { id: 'acme-architect', name: 'Old Archie' },
      { id: 'acme-coder', name: 'Old Cody' },
      { id: 'acme-pr-reviewer', name: 'Old Rev' },
      { id: 'acme-qa', name: 'Old Tessa' },
      { id: 'acme-ops-leader', name: 'Old Thanos' },
      { id: 'treasury', name: 'Company Treasurer' },
    ],
  }, async (url, state) => {
    await installFleet({
      factoryUrl: url,
      token: 'test-admin-token',
      fleet: { existing_agents: { finops: 'treasury' } },
      io: { say: () => undefined, err: () => undefined },
    });
    assert.equal(state.agents.find((a) => a.id === 'acme-conductor')?.name, 'Flow (Fleet Scrum Master)');
    assert.equal(state.agents.find((a) => a.id === 'treasury')?.name, 'Company Treasurer');
    assert.ok(!state.renamed.some((r) => r.id === 'treasury'));
    assert.ok(!state.created.some((a) => a.id === 'acme-finops'));
  });
});

test('CLI rejects extra flags and needs only the factory URL', async () => {
  const err: string[] = [];
  const code = await run(['https://factory.example', '--unsigned-definition'], {
    stdout: { write: () => undefined },
    stderr: { write: (s) => err.push(s) },
  });
  assert.equal(code, 2);
  assert.match(err.join(''), /usage: fleet-install <factory-url>/);
});

test('non-admin sign-in is refused', async () => {
  await withFactory({ admin: false }, async (url) => {
    await assert.rejects(
      () => installFleet({
        factoryUrl: url,
        token: 'test-user-token',
        io: { say: () => undefined, err: () => undefined },
      }),
      /cannot admit agents/,
    );
  });
});
