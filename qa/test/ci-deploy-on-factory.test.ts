// On a factory a CI/CD job cannot reach the Product Portal, so Tessa finds its deploy in Thanos's commit status and no
// agent has to bring it to her (docs/thanos-environments.md sections 4d and 6). Stand-in portal, GitHub and product.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTessaOnEnvironment } from '../src/environment.ts';

const [HEAD, OLD] = ['a'.repeat(40), 'b'.repeat(40)];
const story = '---\nacceptance_criteria:\n  - given: "the notes page"\n    when: "it is open"\n    then: "it shows Notes"\n---\n';
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r())); return `http://127.0.0.1:${(s.address() as AddressInfo).port}`; };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('Tessa tests a CI deploy the portal does not know yet, only for this head, from a GitHub App, and while its turn lasts', async () => {
  const app = createServer((q, r) => { r.setHeader('content-type', q.url === '/' ? 'text/html' : 'application/json'); r.end(q.url === '/' ? '<h1>Notes</h1>' : JSON.stringify({ database: 'reachable', sha: HEAD })); });
  const appUrl = await listen(app) + '/';
  const status = (over: object = {}) => ({ context: 'thanos/deploy/test', state: 'success', target_url: appUrl, created_at: new Date().toISOString(), creator: { type: 'Bot', login: 'acme-thanos[bot]' }, ...over });
  let statuses: unknown[] = [];
  let recordedAt = '2026-01-01T00:00:00.000Z';
  let deployApp: string | undefined = '4242';
  const comments = [{ performed_via_github_app: null }, { performed_via_github_app: { id: 15368, slug: 'github-actions' } }, { performed_via_github_app: { id: 4242, slug: 'acme-thanos' } }];
  const asked: string[] = [];
  const real = globalThis.fetch;
  const saved = { ...process.env };
  Object.assign(process.env, { FACTORY_RUN_TOKEN: 'run', FACTORY_ADDON_FLEET_URL: 'https://portal.example', GITHUB_TOKEN: 'stand-in' });
  delete process.env.FACTORY_GATEKEEPER_EGRESS_URL;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input instanceof Request ? input.url : input));
    if (u.hostname === 'api.github.com') { asked.push(u.pathname); return json(u.pathname.endsWith('/issues/7/comments') ? comments : statuses); }
    if (u.hostname !== 'portal.example') return real(input, init);
    if (u.pathname.endsWith('/environment')) return json({ product: 'notes', environment: { product: 'notes', environment: 'test', cloud: 'aws' }, thanos: 'on', deploy: true, deployApp });
    if (u.pathname.endsWith('/release')) return json({ released: false, detail: 'not the one deployed there' });
    return json({ deployment: { product: 'notes', environment: 'test', cloud: 'aws', url: 'http://127.0.0.1:1/', sha: OLD, status: 'deployed', deployedAt: recordedAt } });
  }) as typeof fetch;
  const run = () => runTessaOnEnvironment({ stateDir: '/nowhere', product: 'notes', storyMarkdown: story, story: 1, repo: 'example-org/notes', pr: 7, head_sha: HEAD, artifact_dir: mkdtempSync(join(tmpdir(), 'tessa-ci-')), allow_private_network: true });
  try {
    for (const [name, s] of [
      ['none', []], ['failed after a success', [status({ state: 'failure' }), status()]], ['posted by a person', [status({ creator: { type: 'User', login: 'acme-thanos[bot]' } })]], ['posted by a workflow of the repository', [status({ creator: { type: 'Bot', login: 'github-actions[bot]' } })]],
      ['its turn is over', [status({ created_at: new Date(Date.now() - 61 * 60_000).toISOString() })]], ['another environment', [status({ context: 'thanos/deploy/pr-7' })]],
    ] as const) {
      statuses = [...s];
      const r = await run();
      assert.equal(r.environment.status, 'not-tested', name);
      assert.match(r.environment.reason!, new RegExp(`runs ${OLD}, not the pull request head`), name);
    }
    statuses = [status()];
    recordedAt = new Date(Date.now() + 1000).toISOString();
    assert.equal((await run()).environment.status, 'not-tested', 'the portal knows of a later deploy');
    recordedAt = '2026-01-01T00:00:00.000Z'; deployApp = undefined;
    assert.equal((await run()).environment.status, 'not-tested', 'it is not known which app deploys');
    deployApp = '4242';
    const r = await run();
    assert.deepEqual([r.environment.status, r.environment.url, r.environment.sha], ['tested', appUrl, HEAD]);
    assert.ok(asked.every((p) => [`/repos/example-org/notes/commits/${HEAD}/statuses`, '/repos/example-org/notes/issues/7/comments'].includes(p)));
  } finally {
    globalThis.fetch = real;
    for (const k of ['FACTORY_RUN_TOKEN', 'FACTORY_ADDON_FLEET_URL', 'GITHUB_TOKEN']) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    app.close(); app.closeAllConnections();
  }
});
