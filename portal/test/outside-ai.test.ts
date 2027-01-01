// An outside AI, from its first call to the end of its access, with nothing but AGENTS.md: the portal is its own process
// below /fleet, as on a factory, and the AI only calls addresses. The factory is a stand-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDefinition } from '../../installer/src/definition.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';

const ADA = 'user:ada.admin';
const fleet = buildDefinition({ commit: 'abcdef1' });
const AGENTS = readFileSync(join(import.meta.dirname, '../../AGENTS.md'), 'utf8');

test('an AI that has only the public repo signs in, does what is next, and is stopped where the person decides', async (t) => {
  const roles = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'];
  const models = new Map<string, unknown>(roles.map((r) => [`acme-${r}`, { approvedModels: [] }]));
  const f = await peopleFactory((method, path, body) => {
    if (path.startsWith('/api/v1/registry/agents')) return [200, roles.map((r) => ({ id: `acme-${r}`, state: 'SLEEPING' }))];
    // Every agent has the skills of this fleet version, so nothing is left to approve.
    const s = /^\/api\/v1\/agents\/acme-([a-z]+)\/skills$/.exec(path);
    if (s) return [200, { adopted: fleet.roles.find((r) => r.role === s[1])!.skills }];
    if (path === '/api/v1/models') return [200, { items: [{ id: 'economy', name: 'economy', approved: true }] }];
    const m = /^\/api\/v1\/agents\/([^/]+)\/models$/.exec(path);
    if (m) { if (method === 'PUT') models.set(m[1]!, body); return [200, models.get(m[1]!)]; }
    return undefined;
  });
  const dir = mkdtempSync(join(tmpdir(), 'outside-ai-'));
  const port = await freePort();
  const P = `http://127.0.0.1:${port}/fleet`;
  let portal: ChildProcess | undefined;
  let log = '';
  const start = async () => {
    portal = spawn(process.execPath, ['src/server.ts'], {
      cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: dir, PORTAL_PORT: String(port), PORTAL_DATA_DIR: join(dir, 'data'), PORTAL_BASE_PATH: '/fleet', PORTAL_PUBLIC_URL: P, PORTAL_FACTORY_URL: f.url, BCL_INTENT_MAP_UPDATE: 'off' },
    });
    portal.stdout!.on('data', (d) => { log += d; });
    portal.stderr!.on('data', (d) => { log += d; });
    for (let i = 0; i < 200; i++) {
      if (await fetch(`${P}/healthz`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`the portal did not start: ${log}`);
  };
  const stop = () => new Promise<void>((r) => { if (!portal || portal.exitCode !== null) return r(); portal.once('exit', () => r()); portal.kill(); });
  t.after(async () => { await stop(); f.close(); rmSync(dir, { recursive: true, force: true }); });
  await start();

  // The AI. It has no cookie, follows no page, and knows the paths that AGENTS.md names.
  let token = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(P + path, { method, redirect: 'manual', headers: { ...(token ? { 'x-portal-agent-token': token } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  for (const named of ['/api/ai/sign-in', '/api/ai/token', '/api/ai/end', '/api/setup/status', '/enablement', '/portal-api/products', '/prd', '/api/openapi.json', '/api/mcp', 'X-Portal-Agent-Token']) assert.ok(AGENTS.includes(named), named);

  const asked = (await call('POST', '/api/ai/sign-in', { name: 'Outside AI' })).json;
  assert.equal((await call('POST', '/api/ai/token', { device_code: asked.device_code })).json.error, 'authorization_pending');

  // The person: one link, the factory's own sign-in, one press.
  const { cookie, to } = await f.signIn(P, ADA, ['admin'], asked.verification_uri.slice(P.length));
  assert.ok(to.endsWith('/ui/ai'), to);
  const page = await (await fetch(asked.verification_uri, { method: 'POST', headers: { cookie, origin: new URL(P).origin }, body: new URLSearchParams({ code: asked.user_code }) })).text();
  assert.ok(page.includes(asked.user_code) && page.includes('Outside AI'));
  await fetch(`${P}/ui/ai/decide`, { method: 'POST', headers: { cookie, origin: new URL(P).origin }, body: new URLSearchParams({ code: asked.user_code, proof: /name="proof" value="([^"]+)"/.exec(page)![1]!, decision: 'approve' }) });

  await new Promise((r) => setTimeout(r, asked.interval * 1000));
  const got = (await call('POST', '/api/ai/token', { device_code: asked.device_code })).json;
  assert.equal(got.person, ADA, JSON.stringify(got));
  token = got.access_token;

  // Fleet setup: it does what is next, once the person said so.
  const step = async (id: string) => (await call('GET', '/api/setup/status')).json.steps.find((s: any) => s.id === id);
  const next = await step('choose-models');
  assert.deepEqual([next.state, next.ai], ['next', 'when told']);
  const offer = (await call('GET', next.call.path)).json.choices[0].name;
  assert.equal((await call(next.call.method, next.call.path, { models: { all: offer } })).json.error, 'person_must_tell');
  assert.equal((await call(next.call.method, next.call.path, { models: { all: offer }, toldByPerson: 'Use the cheap one for everybody' })).status, 200);
  assert.equal((await step('choose-models')).state, 'done');

  // A product, over MCP.
  const tool = async (name: string, args: object) => {
    const r = await call('POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return JSON.parse(r.json.result.content[0].text.replace(/^HTTP \d+ /, ''));
  };
  const made = await tool('register_product', { name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: ADA });
  assert.equal(made.product?.productId, 'widget-shop', JSON.stringify(made));
  const steps = (await tool('product_what_is_left', { product: 'widget-shop' })).steps;
  assert.deepEqual([steps[0].id, steps[0].state, steps.length], ['register-product', 'done', 6]);
  const github = steps.find((s: any) => s.id === 'connect-github');
  assert.equal(github.ai, 'person only');
  assert.equal((await call('GET', '/ui/products/widget-shop/github')).json.error, 'person_only');

  // What it was told to approve is on the disk; no token and no code is, nor in the log.
  const files = readdirSync(join(dir, 'data'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n');
  assert.match(files, /Use the cheap one for everybody/);
  for (const secret of [token, asked.device_code, asked.user_code]) assert.ok(!files.includes(secret) && !log.includes(secret));

  // A restart, such as an update, does not end it. The AI itself does, and then no restart brings it back.
  await stop();
  await start();
  assert.deepEqual([(await call('GET', '/api/ai/access')).status, (await step('choose-models')).state], [200, 'done']);
  assert.equal((await call('POST', '/api/ai/end', {})).status, 200);
  const ended = async () => { const r = await call('GET', '/api/ai/access'); return [r.status, r.json.error]; };
  assert.deepEqual(await ended(), [401, 'ai_access_ended']);
  await stop();
  await start();
  assert.deepEqual(await ended(), [401, 'ai_access_ended']);
});
