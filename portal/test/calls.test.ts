// Every web page action has a call, and the OpenAPI document and the MCP tools say exactly what the access table allows
// (docs/calls.md). Nothing here is a list of its own: each test compares two that have to agree.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { aiMay, matchRoute, ROUTES } from '../src/access-policy.ts';
import { AiRecords } from '../src/ai-records.ts';
import { CALLS, NOT_OFFERED, PAGE_ACTIONS } from '../src/calls.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { callOf } from '../src/mcp.ts';
import { fieldsOf, offeredCalls, openApi, pathFields } from '../src/openapi.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { freePort } from './helpers/free-port.ts';
import { peopleFactory } from './helpers/people-factory.ts';
import { docx, p } from '../scripts/make-prd-files.ts';
import '../../fleet/test/no-lookup.ts';

const SRC = join(import.meta.dirname, '../src');
const routeOf = (key: string) => { const [m, p] = key.split(' ') as [string, string]; return matchRoute(m, p.split('/').filter(Boolean))?.rule ?? null; };
const offered = offeredCalls();

test('every address a program may use has its words, and no words are left over', () => {
  for (const c of offered) assert.ok(CALLS[c.key], `src/calls.ts has no words for ${c.key}`);
  for (const key of [...Object.keys(CALLS), ...Object.keys(NOT_OFFERED)]) assert.ok(routeOf(key), `the access table has no ${key}`);
  assert.deepEqual(Object.keys(CALLS).filter((k) => !offered.some((c) => c.key === k)), []);
  // A rule for several calls, or for all below an address, names at least one of them.
  for (const r of ROUTES.filter((x) => x.access !== 'page' && x.access !== 'agent' && x.access !== 'public')) {
    assert.ok(offered.some((c) => c.rule === r) || Object.keys(NOT_OFFERED).some((k) => routeOf(k) === r), `${r.methods} ${r.path} is in no list`);
  }
  assert.equal(new Set(offered.map((c) => c.words.name)).size, offered.length, 'names are used once');
  for (const c of offered) {
    assert.match(c.words.name, /^[a-z_]{2,40}$/);
    const names = [...pathFields(c.path), ...Object.keys(fieldsOf(c.words.query).properties), ...Object.keys(fieldsOf(c.words.body).properties)];
    assert.equal(new Set(names).size, names.length, `${c.key}: a field has the name of another`);
  }
});

test('everything a person can do on a page has a call an AI may send, or is for the person only and says why', () => {
  for (const a of PAGE_ACTIONS) {
    if ('personOnly' in a) { assert.ok(a.personOnly, a.action); continue; }
    const c = offered.find((x) => x.key === a.call);
    assert.ok(c, `${a.page}, ${a.action}: ${a.call} is not offered`);
    assert.notEqual(c.ai, 'person only', a.call);
  }
  // Each page a form can be sent to is one of these actions, whatever it is.
  const sentTo: Record<string, string> = {
    '* /ui/setup/github-app/start': 'Create GitHub App for an agent', '* /ui/setup/github-app/callback': 'Create GitHub App for an agent',
    '* /ui/setup/registration-app/start': 'Create the registration app', '* /ui/setup/registration-app/callback': 'Create the registration app',
    'GET POST /ui/admin/settings': 'Answer the fleet configuration questions and save', 'GET POST /ui/products/:id/github': 'Start Flo',
    'POST /ui/products/:id/team': 'Add a person to the team, or take one off', 'GET POST /ui/products/:id/**': 'Upload a PRD',
    'GET POST /ui/setup/approvals': 'Approve what the agents may do',
    'GET POST /ui/ai': 'Approve or refuse an AI', 'POST /ui/ai/decide': 'Approve or refuse an AI', 'POST /ui/ai/end': 'End now', 'GET POST /auth/login': 'Sign in', 'POST /auth/logout': 'Sign out',
  };
  const writable = ROUTES.filter((r) => (r.access === 'page' || r.path.startsWith('/auth/')) && r.methods !== 'GET').map((r) => `${r.methods} ${r.path}`);
  assert.deepEqual(writable.sort(), Object.keys(sentTo).sort());
  for (const action of Object.values(sentTo)) assert.ok(PAGE_ACTIONS.some((a) => a.action === action), action);
});

test('every place in the pages that sends something is one of the known actions', () => {
  const sends = /<form[^>]*method="post"|method: '(?:POST|PUT|DELETE)'|\bapi\((?:'(?:POST|PUT|DELETE)'|method)(?=, )(?!, path, body, again)/g;
  const files = ['server.ts', 'setup/github-app-create.ts', 'setup/registration-app.ts', ...['ui', 'maps'].flatMap((d) => (readdirSync(join(SRC, d)) as string[]).map((f) => `${d}/${f}`))];
  const found: Record<string, number> = {};
  for (const f of files.filter((x) => /\.(ts|js|html)$/.test(x))) {
    const n = (readFileSync(join(SRC, f), 'utf8').match(sends) ?? []).length;
    if (n) found[f] = n;
  }
  // A page got a new button or form: add its action to PAGE_ACTIONS with the call for it, then name it here.
  const known: Record<string, string[]> = {
    'server.ts': ['Sign out', 'Sign in'],
    'setup/github-app-create.ts': ['Create GitHub App for an agent'],
    'setup/registration-app.ts': ['Create the registration app'],
    'ui/ai-access.ts': ['End now', 'Approve or refuse an AI', 'End now', 'Approve or refuse an AI'],
    'ui/fleet-approvals.ts': ['Approve what the agents may do'],
    'ui/html.ts': ['Answer the fleet configuration questions and save'],
    'ui/intake.ts': ['Start Flo', 'Add a person to the team, or take one off', 'Add a person to the team, or take one off', 'Upload a PRD'],
    'ui/quality-settings.html': ['Change the product\'s rules', 'Try a review round'],
    'ui/registration.html': ['Register a product'],
    'maps/go-panel.ts': ['Tell Flo to go', 'Write to Flo'],
    'maps/map-page.ts': ['Approve and start building'],
    'maps/progress-page.ts': ['Sign a demo off, or say it is not right'],
    'maps/talk-panel.ts': ['Talk with Archie'],
    'ui/new-product.js': ['Create product'],
    'ui/next-box.ts': ['Upload a PRD'],
    'ui/flow-client.js': [
      'Answer the fleet configuration questions and save', 'Let Cody work in the products\' repos', 'Allow the GitHub sign-in', 'Approve setup for later products', 'Choose the agents\' models', 'Set the fleet budget',
      'Create the fleet\'s test product', 'Answer what Flo asks about the repo', 'Set up Thanos\'s environment', 'Chat with Flo, and send her PRD to Archie',
      'Set the GitHub Apps\' name prefix',
    ],
  };
  assert.deepEqual(found, Object.fromEntries(Object.entries(known).map(([f, actions]) => [f, actions.length])));
  for (const action of Object.values(known).flat()) assert.ok(PAGE_ACTIONS.some((x) => x.action === action), action);
  // The addresses the setup chat writes out are each the call of an action.
  const chat = readFileSync(join(SRC, 'ui/flow-client.js'), 'utf8');
  const calls = PAGE_ACTIONS.flatMap((x) => ('call' in x ? [x.call.split(' ')[1]!] : []));
  for (const [, path] of chat.matchAll(/(?:api\('(?:POST|PUT)', |allowOnce\()'(\/portal-api\/[^']+)'/g)) assert.ok(calls.some((c) => c === path || c.startsWith(`${path}:`)), path);
});

test('the OpenAPI document holds the table\'s calls and nothing else', () => {
  const doc = openApi('https://f.example/fleet') as any;
  const inDoc = Object.entries(doc.paths as Record<string, object>).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p.replace(/\{([a-z]+)\}/gi, ':$1')}`));
  assert.deepEqual(inDoc.sort(), offered.map((c) => c.key).sort());
  assert.deepEqual(doc.servers, [{ url: 'https://f.example/fleet' }]);
  for (const c of offered) {
    const op = doc.paths[c.path.replace(/:([a-z]+)/gi, '{$1}')][c.method.toLowerCase()];
    assert.equal(op['x-ai'], aiMay(c.rule, c.method));
    const fields = op.requestBody?.content['application/json'].schema.properties ?? {};
    assert.equal('toldByPerson' in fields, c.ai === 'when told', c.key);
  }
  assert.ok(!inDoc.some((k) => k.includes('/ui/') || k.includes('/api/agent/')));
});

test('a tool\'s request: ids in the address, the rest in the query or the body, and no way out of the address', () => {
  const by = (name: string) => offered.find((c) => c.words.name === name)!;
  assert.deepEqual(callOf(by('approve_map'), { product: 'shop', map: 'epic-1', revision: 2, toldByPerson: 'x' }), { path: '/api/products/shop/maps/epic-1/approve', body: '{"revision":2,"toldByPerson":"x"}' });
  assert.deepEqual(callOf(by('check_github_org'), { org: 'a&b=c' }), { path: '/portal-api/github-org-access?org=a%26b%3Dc' });
  assert.deepEqual(callOf(by('product'), { product: 'a/../b?x' }), { path: '/api/products/a%2F..%2Fb%3Fx' });
  for (const product of ['..', '.', '', undefined, {}]) assert.deepEqual(callOf(by('product'), { product }), { problem: 'product is needed.' });
});

// ---- The two addresses, on a running portal below a base path.

const ANA = 'user:ana.po', ADA = 'user:ada.admin';
async function world(t: TestContext) {
  const f = await peopleFactory();
  const registry = new InMemoryProductRegistry();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}/fleet`;
  const records = new AiRecords();
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'x', devTypedLogin: false, basePath: '/fleet',
    drafts: draftsWithOwnMaps('widget-shop'), aiRecords: records,
    factorySignIn: new FactorySignIn({ factoryUrl: f.url, publicUrl: base }), factoryUrl: f.url,
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); f.close(); });
  await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: ANA, pm: ANA });
  const call = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const text = await res.text();
    let json: any; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json, headers: res.headers };
  };
  const aiFor = async (who: string, roles: string[] = []) => {
    const cookie = (await f.signIn(base, who, roles)).cookie;
    const asked = (await call({}, 'POST', '/api/ai/sign-in', { name: 'Test AI' })).json;
    const proof = /name="proof" value="([^"]+)"/.exec(await (await fetch(`${base}/ui/ai`, { method: 'POST', headers: { cookie }, body: new URLSearchParams({ code: asked.user_code }) })).text())![1]!;
    await fetch(`${base}/ui/ai/decide`, { method: 'POST', headers: { cookie }, body: new URLSearchParams({ code: asked.user_code, proof, decision: 'approve' }) });
    return { cookie, headers: { 'x-portal-agent-token': (await call({}, 'POST', '/api/ai/token', { device_code: asked.device_code })).json.access_token as string } };
  };
  let n = 0;
  const mcp = async (headers: Record<string, string>, method: string, params: object = {}) => (await call({ accept: 'application/json, text/event-stream', ...headers }, 'POST', '/api/mcp', { jsonrpc: '2.0', id: ++n, method, params }));
  const tool = async (headers: Record<string, string>, name: string, args: object = {}) => {
    const r = await mcp(headers, 'tools/call', { name, arguments: args });
    assert.equal(r.status, 200, r.text);
    const text = r.json.result.content[0].text as string;
    return { failed: r.json.result.isError === true, text, json: r.json.result.isError ? undefined : JSON.parse(text) };
  };
  return { f, registry, base, records, call, aiFor, mcp, tool };
}

test('MCP: hello, the tools, and what is not there', async (t) => {
  const w = await world(t);
  const ana = await w.aiFor(ANA);
  const hello = await w.mcp(ana.headers, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.match(hello.headers.get('content-type')!, /^application\/json/);
  assert.deepEqual([hello.json.result.protocolVersion, hello.json.result.capabilities, hello.json.result.serverInfo.name], ['2025-06-18', { tools: {} }, 'product-portal']);
  assert.equal((await w.mcp(ana.headers, 'initialize', { protocolVersion: '1999-01-01' })).json.result.protocolVersion, '2025-11-25');
  const note = await w.call(ana.headers, 'POST', '/api/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepEqual([note.status, note.text], [202, '']);
  const { tools } = (await w.mcp(ana.headers, 'tools/list')).json.result;
  assert.deepEqual(tools.map((x: any) => x.name).sort(), offered.filter((c) => c.rule.access !== 'public').map((c) => c.words.name).sort());
  const approve = tools.find((x: any) => x.name === 'approve_map');
  assert.deepEqual(approve.inputSchema.required, ['product', 'map', 'revision', 'toldByPerson']);
  assert.deepEqual((await w.mcp(ana.headers, 'ping')).json.result, {});
  assert.deepEqual([(await w.mcp(ana.headers, 'resources/list')).json.error.code, (await w.mcp(ana.headers, 'tools/call', { name: 'nope' })).json.error.code], [-32601, -32602]);
  assert.equal((await w.mcp({ ...ana.headers, 'mcp-protocol-version': '1999-01-01' }, 'ping')).status, 400);
  // A page on another site, with its own origin.
  assert.equal((await w.call({ ...ana.headers, origin: 'https://ai.example' }, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).json.error, 'cross_site_request');
  assert.deepEqual([(await w.call(ana.headers, 'GET', '/api/mcp')).status, (await w.call(ana.headers, 'DELETE', '/api/mcp')).status, (await w.call(ana.headers, 'POST', '/api/mcp', '[]')).status], [405, 405, 400]);
});

test('an AI sends a PRD as a file, by MCP and by the call, and a large one only by the call', async (t) => {
  const w = await world(t), ana = await w.aiFor(ANA);
  const schemas = [(await w.mcp(ana.headers, 'tools/list')).json.result.tools.find((x: any) => x.name === 'send_prd').inputSchema, (openApi('https://x') as any).paths['/portal-api/products/{product}/prd'].post.requestBody.content['application/json'].schema];
  for (const s of schemas) assert.deepEqual([s.properties.file.required, s.properties.prd.type, (s.required ?? []).includes('prd')], [['name', 'contentBase64'], 'string', false]);
  const product = (await w.call(ana.headers, 'GET', '/portal-api/products')).json.products[0].productId;
  const file = (bytes: Buffer) => ({ name: 'prd.docx', contentBase64: bytes.toString('base64') });
  const sent = await w.tool(ana.headers, 'send_prd', { product, file: file(docx(p('People track their orders.'))) });
  const body = JSON.parse(sent.text.replace(/^HTTP \d+ /, ''));
  assert.deepEqual([body.session.prd, body.session.file.kind, body.session.file.notes], ['People track their orders.', 'docx', []], sent.text);
  assert.match((await w.tool(ana.headers, 'send_prd', { product })).text, /prd_required/);
  const large = file(docx(p('Large.'), { parts: [{ name: 'word/media/a.png', data: randomBytes(2_000_000) }] }));
  assert.equal((await w.mcp(ana.headers, 'tools/call', { name: 'send_prd', arguments: { product, file: large } })).status, 413);
  assert.equal((await w.call(ana.headers, 'POST', `/portal-api/products/${product}/prd`, { file: large })).json.session.prd, 'Large.');
});

test('MCP and OpenAPI are for someone who is signed in, and the tools for an AI only', async (t) => {
  const w = await world(t);
  assert.deepEqual([(await w.mcp({}, 'tools/list')).status, (await w.mcp({ 'x-portal-agent-token': 'portal_ai_nonsense' }, 'tools/list')).status, (await w.call({}, 'GET', '/api/openapi.json')).status], [401, 401, 401]);
  const ana = await w.aiFor(ANA);
  assert.equal((await w.mcp({ cookie: ana.cookie }, 'tools/list')).status, 403, 'a page can not use them with the person\'s cookie');
  assert.equal((await w.mcp({ ...ana.headers, origin: 'https://evil.example' }, 'tools/list')).status, 403);
  const doc = await w.call(ana.headers, 'GET', '/api/openapi.json');
  assert.deepEqual([doc.status, doc.json.servers], [200, [{ url: w.base }]]);
  assert.ok(doc.json.paths['/api/products/{product}/enablement'], 'the paths are below the server\'s address');
});

test('a tool does what the call does: the same rights, the same word that the person told it to, the same record', async (t) => {
  const w = await world(t);
  const [ana, ben, ada] = [await w.aiFor(ANA), await w.aiFor('user:ben.dev'), await w.aiFor(ADA, ['admin'])];
  assert.deepEqual((await w.tool(ana.headers, 'my_products')).json.products.map((p: any) => p.productId), ['widget-shop']);
  assert.deepEqual((await w.tool(ben.headers, 'my_products')).json.products, []);
  const other = await w.tool(ben.headers, 'product_what_is_left', { product: 'widget-shop' });
  assert.deepEqual([other.failed, other.text.startsWith('HTTP 404 ')], [true, true], other.text);
  const left = (await w.tool(ana.headers, 'product_what_is_left', { product: 'widget-shop' })).json;
  assert.deepEqual(left, (await w.call(ana.headers, 'GET', '/api/products/widget-shop/enablement')).json);
  assert.match((await w.tool(ana.headers, 'fleet_what_is_left')).text, /^HTTP 403 /);
  assert.equal((await w.tool(ada.headers, 'fleet_what_is_left')).json.steps.length, 7);

  // The maps, whole, so that the AI can show what would be approved.
  const maps = (await w.tool(ana.headers, 'maps', { product: 'widget-shop' })).json.maps as any[];
  const map = maps.find((m) => m.kind === 'epic-map');
  assert.deepEqual([map.approved, map.flo, map.url], [null, null, `${w.base}/ui/products/widget-shop/maps/${map.id}`]);
  const whole = (await w.tool(ana.headers, 'map', { product: 'widget-shop', map: map.id })).json;
  assert.deepEqual([whole.revision, whole.title, typeof whole.map], [map.revision, map.title, 'object']);
  assert.match((await w.tool(ana.headers, 'map', { product: 'widget-shop', map: 'nope' })).text, /map_not_found/);

  const args = { product: 'widget-shop', map: map.id, revision: map.revision };
  assert.match((await w.tool(ana.headers, 'approve_map', args)).text, /^HTTP 403 .*person_must_tell/);
  assert.match((await w.tool(ana.headers, 'approve_map', { ...args, toldByPerson: '<what the person told you>' })).text, /placeholder_left/);
  assert.deepEqual(w.records.list(() => true), []);
  const done = await w.tool(ana.headers, 'approve_map', { ...args, toldByPerson: 'Yes, approve this map as you showed it' });
  assert.equal(done.failed, false, done.text);
  assert.deepEqual(w.records.list(() => true).map((r) => [r.person, r.ai, r.told, r.call, r.status]), [[ANA, 'Test AI', 'Yes, approve this map as you showed it', `POST /api/products/widget-shop/maps/${map.id}/approve`, 201]]);
  assert.equal((await w.tool(ana.headers, 'map', { product: 'widget-shop', map: map.id })).json.approved.by, ANA);

  // The person ends it: the tools are gone with the next message.
  assert.equal((await w.call({ cookie: ana.cookie }, 'POST', '/api/ai/end', {})).status, 200);
  assert.equal((await w.mcp(ana.headers, 'tools/list')).status, 401);
});
