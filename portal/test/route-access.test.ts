// Every address of the portal, asked for by someone not signed in, someone outside the product, a member of the product,
// a fleet admin and an agent. The addresses come from the access table, which the portal checks before any handler, so
// an address missing from the table answers 404 and one added to it is walked here.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { ROUTES, matchRoute, type RouteRule } from '../src/access-policy.ts';
import { AGENT_HEADER, AgentCredentials, agentCredentialsFromEnv } from '../src/agent-credential.ts';
import { startFleet } from '../../harness/fleet.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const TOKEN = 'cody-test-credential-0123456789abcdef';
const REV_TOKEN = 'rev-test-credential-0123456789abcdef0';
const PRODUCT = 'widget-shop';

type Who = 'anonymous' | 'outsider' | 'member' | 'admin' | 'agent' | 'rev' | 'unknown agent';

let server: Server;
let base = '';
let registry: InMemoryProductRegistry;
const headers = {} as Record<Who, Record<string, string>>;
let requestId = '';

before(async () => {
  registry = new InMemoryProductRegistry();
  const adminSettings = new InMemoryAdminSettingsStore();
  await adminSettings.put({ repo_creation: { who: 'any-product-team' } }, 'fleet.admin');
  server = createPortal({
    registry,
    adminSettings,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    // The cost module is on, so its addresses are walked too.
    fleet: await startFleet({ modules: ['cost'] }),
    isAdmin: (req) => (req.headers.cookie ?? '').includes(adminSession),
    agentCredentials: new AgentCredentials(`cody=${TOKEN}\nrev=${REV_TOKEN}`),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const adminCookie = await sessionCookieFor(base, 'fleet.admin');
  adminSession = adminCookie.split('=')[1]!;
  Object.assign(headers, {
    anonymous: {},
    outsider: { cookie: await sessionCookieFor(base, 'out.sider') },
    member: { cookie: await sessionCookieFor(base, 'pat.po') },
    admin: { cookie: adminCookie },
    agent: { [AGENT_HEADER]: TOKEN },
    rev: { authorization: `Bearer ${REV_TOKEN}` },
    'unknown agent': { authorization: 'Bearer not-a-configured-credential-0123456789' },
  });
  await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', costCenter: 'CC-1', costCenterOwner: 'casey.owner' });
  const made = await call('member', 'POST', '/api/small-work', { repo: 'example-org/widget-shop', title: 'Fix the button' });
  assert.equal(made.status, 201);
  requestId = (JSON.parse(made.text) as { id: string }).id;
});

let adminSession = 'none';
after(() => { server.closeAllConnections(); server.close(); });

async function call(who: Who, method: string, path: string, body?: unknown) {
  const res = await fetch(base + path, {
    method, redirect: 'manual',
    headers: { ...headers[who], ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, text: await res.text(), location: res.headers.get('location') };
}

/** An address for a rule, with the real product and small-work request in it. */
function addressOf(rule: RouteRule): string {
  return rule.path.replace(':product', PRODUCT).replace(':request', requestId).replace(':owner', 'example-org').replace(':repo', 'widget-shop')
    .replace(':center', 'CC-1').replace('/ui/products/:id/**', `/ui/products/${PRODUCT}/drafts`)
    .replace(':epic', '7').replace(':id', PRODUCT).replace('**', 'epic-1/revisions').replace(/:[a-z]+/g, '1');
}

/** Bodies that name the product where the address does not. */
function bodyFor(rule: RouteRule): unknown {
  if (rule.path === '/api/small-work') return { repo: 'example-org/widget-shop', title: 'Another' };
  if (rule.path.startsWith('/api/runs/')) return { productId: PRODUCT, runId: 'run-walk', costUsd: 1 };
  if (rule.path === '/api/qa/gate') return { productId: PRODUCT, result: {} };
  return {};
}

// The addresses for a portal on a factory are asked for in agent-assertion.test.ts.
const walked = ROUTES.filter((r) => !r.factoryOnly && !r.onFactory).flatMap((rule) =>
  (rule.methods === '*' ? ['GET', 'POST', 'PUT'] : rule.methods.split(' ').filter((m) => m !== 'HEAD')).map((method) => ({ rule, method })));

const PUBLIC = ['GET /auth/callback', 'GET /auth/factory/start', 'GET /auth/login', 'GET /healthz', 'GET /readyz', 'GET /ui/flow-client.js', 'GET /ui/flow-mascot.webp', 'GET /ui/new-product.js', 'GET /ui/next-box.js', 'POST /api/ai/sign-in', 'POST /api/ai/token', 'POST /auth/login', 'POST /auth/logout'];

test('the public list is sign-in (a person\'s or their AI\'s), the health check and static files, and nothing else', () => {
  assert.deepEqual(walked.filter((w) => w.rule.access === 'public').map((w) => `${w.method} ${w.rule.path}`).sort(), PUBLIC);
});

test('someone not signed in, or with an unknown agent credential, gets 401 from every other address', async () => {
  for (const { rule, method } of walked) {
    if (rule.access === 'public') continue;
    for (const who of ['anonymous', 'unknown agent'] as const) {
      const r = await call(who, method, addressOf(rule), method === 'GET' ? undefined : bodyFor(rule));
      assert.equal(r.status, 401, `${who}: ${method} ${rule.path} answered ${r.status} ${r.text.slice(0, 200)}`);
      assert.doesNotMatch(r.text, /widget-shop"|Widget Shop|pat\.po|tl\.lee|CC-1/, `${who}: ${method} ${rule.path} shows product data`);
    }
  }
});

test('an outsider gets 404 from a product\'s addresses, sees none of its data, and changes nothing', async () => {
  const before = JSON.stringify(await registry.list());
  const wrote = JSON.stringify((await call('member', 'GET', `/api/products/${PRODUCT}/review-rounds`)).text);
  for (const { rule, method } of walked) {
    if (rule.access === 'public' || rule.access === 'session' || rule.path === '/api/products' && method === 'POST') continue;
    const r = await call('outsider', method, addressOf(rule), method === 'GET' ? undefined : bodyFor(rule));
    const label = `outsider: ${method} ${rule.path} answered ${r.status} ${r.text.slice(0, 200)}`;
    if (['product', 'member', 'team'].includes(rule.access)) assert.equal(r.status, 404, label);
    else if (rule.access === 'admin' || rule.access === 'agent') assert.equal(r.status, 403, label);
    else if (rule.access === 'handler') {
      // Lists answer with nothing in them; the owner-only writes answer 403 as process/approval.md says; the rest 404.
      if (method === 'GET' && ['/api/small-work', '/api/products', '/portal-api/products'].includes(rule.path)) {
        assert.equal(r.status, 200, label);
        assert.ok(['[]', '{"products":[]}'].includes(r.text), label);
      } else assert.equal(r.status, method === 'PUT' ? 403 : 404, label);
    }
    assert.doesNotMatch(r.text, /Widget Shop|pat\.po|tl\.lee/, label);
  }
  assert.equal(JSON.stringify(await registry.list()), before);
  assert.equal(JSON.stringify((await call('member', 'GET', `/api/products/${PRODUCT}/review-rounds`)).text), wrote);
});

test('an outsider gets the same answer for a product that exists and one that does not', async () => {
  for (const { rule, method } of walked) {
    if (!['product', 'member', 'team'].includes(rule.access) && !rule.path.startsWith('/api/runs/')) continue;
    const swap = (v: string) => v.replaceAll(PRODUCT, 'no-such-product');
    const body = method === 'GET' ? undefined : bodyFor(rule);
    const real = await call('outsider', method, addressOf(rule), body);
    const none = await call('outsider', method, swap(addressOf(rule)), body && JSON.parse(swap(JSON.stringify(body))));
    assert.deepEqual(real, none, `${method} ${rule.path}`);
  }
});

test('a member of the product is let through to its addresses, and not to the fleet admin\'s', async () => {
  for (const { rule, method } of walked) {
    if (rule.access === 'public' || rule.path === '/ui/products/:id/**') continue;
    const r = await call('member', method, addressOf(rule), method === 'GET' ? undefined : bodyFor(rule));
    const label = `member: ${method} ${rule.path} answered ${r.status} ${r.text.slice(0, 200)}`;
    assert.notEqual(r.status, 401, label);
    if (rule.access === 'admin' || rule.access === 'agent') assert.equal(r.status, 403, label);
    else {
      assert.doesNotMatch(r.text, /"product_not_found"|"comment_forbidden"|"repo_not_registered"|"request_not_found"/, label);
      if (!rule.path.includes('/maps/')) assert.notDeepEqual([r.status, r.text], [404, '{"error":"not_found"}'], `the table names an address no handler answers: ${label}`);
    }
    assert.ok(r.status < 500 || r.status === 503, label);
  }
});

test('an agent reaches only the addresses agents need', async () => {
  const allowed: string[] = [];
  for (const { rule, method } of walked) {
    if (rule.access === 'public') continue;
    const r = await call('agent', method, addressOf(rule), method === 'GET' ? undefined : bodyFor(rule));
    const label = `agent: ${method} ${rule.path} answered ${r.status} ${r.text.slice(0, 200)}`;
    if (rule.agents && rule.access !== 'agent') {
      allowed.push(`${method} ${rule.path}`);
      assert.ok(![401, 403].includes(r.status), label);
      assert.doesNotMatch(r.text, /"product_not_found"|"repo_not_registered"|"request_not_found"/, label);
    } else assert.equal(r.status, 403, label);
  }
  assert.deepEqual(allowed, [
    'GET /api/small-work', 'POST /api/small-work', 'GET /api/small-work/:request', 'POST /api/small-work/:request/size-check',
    'POST /api/small-work/:request/start', 'GET /api/start-state/:product', 'GET /api/repos/:owner/:repo', 'POST /api/runs/start',
    'POST /api/runs/finish', 'POST /api/qa/gate', 'GET /api/products/:product/map-approvals/:map', 'GET /api/products/:product/review-rounds', 'POST /api/products/:product/review-rounds',
    'POST /api/demos/:product/:map/sign-offs', 'GET /api/products/:product/stories',
    'POST /api/products/:product/ready', 'GET /api/products/:product/epic-reviews/:epic',
  ]);
});

test('only Rev records an epic review, and a member can read it', async () => {
  const path = `/api/products/${PRODUCT}/epic-reviews/12`;
  const review = { outcome: 'pass_to_approval', text_sha256: 'a'.repeat(64) };
  assert.equal((await call('agent', 'PUT', path, review)).status, 403);
  assert.equal((await call('admin', 'PUT', path, review)).status, 403);
  assert.equal((await call('member', 'GET', path)).status, 404);
  assert.equal((await call('rev', 'PUT', path, { outcome: 'fine', text_sha256: 'x' })).status, 400);
  assert.equal((await call('rev', 'PUT', path, review)).status, 200);
  assert.equal((JSON.parse((await call('member', 'GET', path)).text) as { author: string }).author, 'rev');
});

test('a yes to branch protection counts only from a signed-in person, as true, for one existing repo', async () => {
  const save = (who: Who, n: number, more: object) => call(who, 'POST', '/portal-api/products', { name: `Protect ${n}`, productId: `protect-${n}`, kind: 'existing', repos: [`example-org/protect-${n}`], techLead: 'pat.po', pm: 'pat.po', ...more });
  assert.equal((await save('agent', 1, { protectBranch: true })).status, 403);
  assert.equal((await save('rev', 1, { protectBranch: true })).status, 403);
  assert.equal((await save('anonymous', 1, { protectBranch: true })).status, 401);
  assert.equal(await registry.get('protect-1'), null);
  const yes = async (n: number) => (await registry.get(`protect-${n}`))?.branchProtectionYes;
  let n = 1;
  for (const v of ['true', 'yes', 1, null, false, undefined]) {
    n += 1;
    assert.equal((await save('member', n, { protectBranch: v })).status, 201);
    assert.equal(await yes(n), undefined, String(v));
  }
  // Nobody can speak for someone else: the person is the one signed in.
  assert.equal((await save('member', 20, { protectBranch: true, branchProtectionYes: { repo: 'example-org/other', confirmedBy: 'someone' } })).status, 201);
  const given = await yes(20);
  assert.deepEqual([given?.repo, given?.confirmedBy], ['example-org/protect-20', 'pat.po']);
});

test('a fleet admin may use a product they are not on, but not decide for its team', async () => {
  assert.equal((await call('admin', 'GET', `/api/products/${PRODUCT}`)).status, 200);
  assert.equal((await call('admin', 'GET', '/api/start-state/fallback')).status, 200);
  assert.equal((await call('admin', 'GET', '/api/cost-centers/CC-1/charges')).status, 200);
  assert.equal((await call('admin', 'POST', `/api/products/${PRODUCT}/items/epic-1/approvals`, { version: 1 })).status, 404);
  assert.equal((await call('admin', 'POST', `/api/products/${PRODUCT}/maps/epic-1/approve`, {})).status, 404);
});

test('small work: a person sees their own request for a repo no product claims, and cannot size or start it', async () => {
  const made = await call('outsider', 'POST', '/api/small-work', { repo: 'example-org/unclaimed', title: 'Fix a typo' });
  assert.equal(made.status, 201);
  const { id, submittedBy } = JSON.parse(made.text) as { id: string; submittedBy: string };
  assert.equal(submittedBy, 'out.sider');
  assert.equal((await call('outsider', 'GET', `/api/small-work/${id}`)).status, 200);
  assert.deepEqual((JSON.parse((await call('outsider', 'GET', '/api/small-work')).text) as Array<{ id: string }>).map((r) => r.id), [id]);
  assert.equal((await call('member', 'GET', `/api/small-work/${id}`)).status, 404);
  assert.equal((await call('outsider', 'POST', `/api/small-work/${id}/start`)).status, 404);
  assert.equal((await call('agent', 'GET', `/api/small-work/${id}`)).status, 200);
});

test('an address that is not in the table is answered 404 whoever asks', async () => {
  for (const who of ['anonymous', 'member', 'admin', 'agent'] as const) {
    for (const [method, path] of [['GET', '/api/nothing-here'], ['DELETE', `/api/products/${PRODUCT}`], ['GET', '/ui/nothing-here'], ['POST', '/healthz'], ['PATCH', '/api/admin/settings']] as const) {
      const r = await call(who, method, path);
      assert.deepEqual([r.status, r.text], [404, '{"error":"not_found"}'], `${who} ${method} ${path}`);
    }
  }
  assert.equal(matchRoute('GET', ['api', 'products', PRODUCT, 'secret-new-route']), null);
});

test('extra slashes in an address do not get around the table', async () => {
  for (const path of [`//api//products//${PRODUCT}`, `/api/products/${PRODUCT}/`, `/api/products/${PRODUCT}//team`, `/x/../api/products/${PRODUCT}`]) {
    const { port } = server.address() as AddressInfo;
    const { request } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const q = request({ host: '127.0.0.1', port, path }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      q.on('error', reject);
      q.end();
    });
    assert.ok([401, 404].includes(status), `${path} answered ${status}`);
  }
});

// ---- Agent credentials.

test('with no agent credential configured, no agent is let in', async () => {
  const off = createPortal({ registry: new InMemoryProductRegistry(), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester' });
  await new Promise<void>((r) => off.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(off.address() as AddressInfo).port}`;
  try {
    for (const h of [{ [AGENT_HEADER]: TOKEN }, { authorization: `Bearer ${TOKEN}` }, { authorization: 'Bearer ' }, { [AGENT_HEADER]: '' }] as Array<Record<string, string>>) {
      const res = await fetch(at + '/api/small-work', { headers: h });
      await res.arrayBuffer();
      assert.equal(res.status, 401);
    }
  } finally { off.close(); }
});

test('agent credentials are read from the settings or a file, and a malformed one is refused without showing it', async () => {
  assert.equal(agentCredentialsFromEnv({}).configured, false);
  const both = agentCredentialsFromEnv({ PORTAL_AGENT_TOKENS: `cody=${TOKEN}, cody=${REV_TOKEN}` });
  const ask = (creds: AgentCredentials, value: string) => creds.agentFor({ headers: { authorization: `Bearer ${value}` } } as never);
  assert.equal(ask(both, TOKEN), 'cody');
  assert.equal(ask(both, REV_TOKEN), 'cody');
  assert.equal(ask(both, TOKEN + 'x'), null);
  const dir = await mkdtemp(join(tmpdir(), 'portal-agents-'));
  try {
    writeFileSync(join(dir, 'tokens'), `rev=${REV_TOKEN}\n`);
    assert.equal(ask(agentCredentialsFromEnv({ PORTAL_AGENT_TOKENS_FILE: join(dir, 'tokens') }), REV_TOKEN), 'rev');
    assert.throws(() => agentCredentialsFromEnv({ PORTAL_AGENT_TOKENS_FILE: join(dir, 'missing') }), (e: Error) => !e.message.includes(dir));
  } finally { await rm(dir, { recursive: true, force: true }); }
  for (const bad of ['short=abc', TOKEN, `Cody Name=${TOKEN}`, `a=${TOKEN},b=${TOKEN}`]) {
    assert.throws(() => new AgentCredentials(bad), (e: Error) => !e.message.includes(TOKEN) && !e.message.includes('abc'), bad.slice(0, 5));
  }
});

test('the credential comparison is the constant-time one', () => {
  const source = readFileSync(new URL('../src/agent-credential.ts', import.meta.url), 'utf8');
  assert.match(source, /timingSafeEqual\(entry\.digest, want\)/);
});
