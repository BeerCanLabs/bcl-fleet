// Times the portal's main addresses with many products (portal/README.md, "Speed with many products").
// Usage: node scripts/bench.ts [--products 1,50,500] [--requests 60] [--factory-delay 300] [--server <path to a server.ts>] [--json]
// --server times another version of the portal on the same data. --factory-delay also times the pages that ask a
// factory, with a stand-in that takes that many milliseconds for each answer; 0 leaves them out.
// It writes a data folder of its own under the system's temporary folder, starts the portal on it with the development
// sign-in, and removes the folder afterwards. It never touches a running portal or its data.

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DraftStore } from '../src/intake/drafts.ts';
import { GroomingWorkspace } from '../src/grooming/workspace.ts';
import { normalizeMap } from '../../packages/map-design-system/src/model.ts';
import { InMemoryApprovalStore } from '../src/approval/store.ts';

const flag = (name: string, fallback: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const sizes = flag('--products', '1,50,500').split(',').map(Number);
const requests = Number(flag('--requests', '60'));
const factoryDelay = Number(flag('--factory-delay', '300'));
const serverFile = resolve(flag('--server', fileURLToPath(new URL('../src/server.ts', import.meta.url))));
const prd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const WHO = 'pat.po';
const PERSON = 'user:pat';
const team = [{ id: WHO, role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

/** A folder as a portal with this many products in use would leave it: drafts, sessions, grooming, approvals, small work. */
function seed(count: number, going = false): string {
  const dir = mkdtempSync(join(tmpdir(), 'portal-bench-'));
  const drafts = new DraftStore();
  const approvals = new InMemoryApprovalStore();
  const grooming = new GroomingWorkspace({ approvals, dataDir: dir });
  const products = [];
  const sessions = [];
  const smallWork = [];
  const at = '2026-12-01T00:00:00.000Z';
  for (let i = 1; i <= count; i++) {
    const productId = `product-${i}`;
    const text = prd.replace(/^product: .*/m, `product: ${productId}`);
    products.push({
      name: `Product ${i}`, repos: [`example-org/${productId}`], techLead: 'tl.lee', pm: WHO, productId, createdAt: at, team, owner: WHO,
      ...(going ? { owner: PERSON, pm: PERSON, team: [{ id: PERSON, role: 'product_owner' }] } : {}),
      flowRun: going ? { runId: `run-${i}`, state: 'running', progress: 'Working.', startedBy: PERSON }
        : { runId: `run-${i}`, state: 'succeeded', progress: 'Done.', result: 'Flo onboarded it.', startedBy: WHO },
    });
    for (let d = 0; d < 3; d++) drafts.publish({ productId, sessionId: `s-${i}-${d}`, actor: WHO, prd: text });
    sessions.push({ id: `s-${i}`, productId, actor: WHO, prd: text, createdAt: at, agent: 'archie', participants: ['archie'], messages: [{ from: 'member', text }, { from: 'archie', text: 'Received.' }] });
    grooming.propose({ productId, prd: text, team, approval_rule: { roles: ['product_owner'] } });
    grooming.approveEpic({ productId, epicNumber: 1, actor: WHO });
    for (let w = 0; w < 4; w++) smallWork.push({ id: `w-${i}-${w}`, repo: `example-org/${productId}`, title: `Small fix ${w}`, body: 'Details. '.repeat(20), productId, productSource: 'registered', status: 'triaged', inBacklog: true, createdAt: at });
  }
  mkdirSync(dir, { recursive: true });
  const write = (file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value, null, 2));
  write('products.json', { version: 1, products });
  write('drafts.json', { drafts: products.flatMap((p) => drafts.history(p.productId)) });
  write('archie-sessions.json', { sessions });
  write('approvals.json', { products: Object.fromEntries(products.map((p) => [p.productId, approvals.exportProduct(p.productId)])) });
  write('small-work.json', { requests: smallWork });
  return dir;
}

const freePort = () => new Promise<number>((done) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)); });
});
const pct = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))]!;

export interface Row { products: number; route: string; p50: number; p95: number }

async function measure(count: number): Promise<Row[]> {
  const dir = seed(count);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_DEV_TYPED_LOGIN: '1', PORTAL_FAIR_USE_FACTOR: '0' };
  for (const k of ['PORTAL_FACTORY_URL', 'PORTAL_PUBLIC_URL', 'NODE_TEST_CONTEXT', 'PORTAL_BASE_PATH', 'ADDON_BASE_PATH']) delete env[k];
  const child = spawn(process.execPath, [serverFile], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ }
      if (i > 400) throw new Error('the portal did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
    const login = await fetch(base + '/auth/login', { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal: WHO }) });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const call = async (method: string, path: string, body?: unknown) => {
      const started = performance.now();
      const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      await res.arrayBuffer();
      if (res.status >= 400) throw new Error(`${method} ${path} answered ${res.status}`);
      return performance.now() - started;
    };
    // A slice on every seeded map, for the comments.
    const map = await (await fetch(`${base}/portal-api/products/product-1/drafts`, { headers: { cookie } })).json() as { draft: { maps: Array<{ json: unknown }> } };
    const slice = normalizeMap(map.draft.maps[0]!.json).lanes[0]!.id;
    const id = (i: number) => `product-${(i * 37) % count + 1}`;
    const routes: Array<[string, (i: number) => [string, string, unknown?]]> = [
      ['GET /healthz', () => ['GET', '/healthz']],
      ['GET /ui/products', () => ['GET', '/ui/products']],
      ['GET /api/products', () => ['GET', '/api/products']],
      ['GET /portal-api/guided-setup', () => ['GET', '/portal-api/guided-setup']],
      ['GET /api/repos/:owner/:repo', (i) => ['GET', `/api/repos/example-org/${id(i)}`]],
      ['GET /ui/products/:id', (i) => ['GET', `/ui/products/${id(i)}`]],
      ['GET /ui/products/:id/maps/epic-1', (i) => ['GET', `/ui/products/${id(i)}/maps/epic-1`]],
      ['GET /api/.../maps/epic-1/comments', (i) => ['GET', `/api/products/${id(i)}/maps/epic-1/comments`]],
      ['GET /api/.../items/epic-1/approvals', (i) => ['GET', `/api/products/${id(i)}/items/epic-1/approvals`]],
      ['GET /api/small-work', () => ['GET', '/api/small-work']],
      ['POST /api/small-work', (i) => ['POST', '/api/small-work', { repo: `example-org/${id(i)}`, title: 'A small fix' }]],
      ['POST /api/.../items/epic-1/approvals', (i) => ['POST', `/api/products/${id(i)}/items/epic-1/approvals`, { version: 1 }]],
      ['PUT /api/.../team', (i) => ['PUT', `/api/products/${id(i)}/team`, { team }]],
      ['POST /api/.../maps/epic-1/comments', (i) => ['POST', `/api/products/${id(i)}/maps/epic-1/comments`, { target: { kind: 'slice', id: slice }, text: `Comment ${i}` }]],
      ['POST /portal-api/products/:id/prd', (i) => ['POST', `/portal-api/products/${id(i)}/prd`, { prd: prd.replace(/^product: .*/m, `product: ${id(i)}`) }]],
    ];
    const rows: Row[] = [];
    for (const [route, at] of routes) {
      const times: number[] = [];
      try {
        for (let i = 0; i < 5; i++) await call(...at(i)); // warm up
        for (let i = 0; i < requests; i++) times.push(await call(...at(i)));
        rows.push({ products: count, route, p50: pct(times, 0.5), p95: pct(times, 0.95) });
      } catch (err) {
        console.error(`skipped: ${(err as Error).message}`);
      }
    }
    return rows;
  } finally {
    child.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A factory that takes `factoryDelay` ms for each answer, and signs in PERSON as a factory admin. */
async function slowFactory() {
  const agents = ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => ({ id: `acme-${r}`, name: r, state: 'SLEEPING' }));
  const server = createHttpServer((req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path = new URL(req.url!, base).pathname;
    const body = path.includes('oauth-protected-resource') ? { resource: `${base}/api`, authorization_servers: [base] }
      : path.includes('oauth-authorization-server') ? { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register` }
      : path === '/register' ? { client_id: 'portal' }
      : path === '/token' ? { access_token: 'token', expires_in: 3600 }
      : path === '/api/v1/whoami' ? { actor: PERSON, roles: ['admin'] }
      : path === '/api/v1/registry/agents' ? { agents: [...agents, { id: 'finley', name: 'Chuck Finley', houseStaff: true, state: 'SLEEPING' }] }
      : path === '/api/v1/models' ? { models: [{ name: 'm1' }] }
      : path.endsWith('/models') ? { currentModel: 'm1' }
      : path.endsWith('/installations') ? { configured: true, owners: [{ org: 'acme', installed: true, repositorySelection: 'all', repositories: [], permissions: { contents: 'read' } }] }
      : path.endsWith('/policy') ? { budgetUsd: { perMonth: 10 } }
      : path === '/api/v1/spend/budgets' ? { current: { budgets: { totalMonthUsd: 100 } } }
      : path.startsWith('/api/v1/runs/') ? { state: 'WORKING' } : null;
    setTimeout(() => { res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }, path.startsWith('/api/') ? factoryDelay : 0);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The pages that ask a factory, each opened the way a person opens them: a few times, a different product each time. */
async function measureWithFactory(count: number): Promise<Row[]> {
  const dir = seed(count, true);
  const factory = await slowFactory();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env, PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_FACTORY_URL: factory.url, PORTAL_PUBLIC_URL: base, PORTAL_FLEET_COMPANY: 'acme',
    PORTAL_RUN_CHECK_SECONDS: '0', BCL_INTENT_MAP_UPDATE: 'off', BCL_FLEET_STATE_DIR: join(dir, 'fleet-state'),
  };
  for (const k of ['PORTAL_DEV_TYPED_LOGIN', 'NODE_TEST_CONTEXT', 'PORTAL_BASE_PATH', 'ADDON_BASE_PATH']) delete env[k];
  const child = spawn(process.execPath, [serverFile], { env, stdio: ['ignore', 'ignore', 'ignore'] });
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch { /* starting */ }
      if (i > 400) throw new Error('the portal did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
    const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(name))!;
    const started = await fetch(base + '/auth/factory/start', { redirect: 'manual' });
    const state = new URL(started.headers.get('location')!).searchParams.get('state')!;
    const back = await fetch(`${base}/auth/callback?code=c&state=${state}`, { redirect: 'manual', headers: { cookie: cookieOf(started, 'portal_login') } });
    const cookie = cookieOf(back, 'portal_session');
    const rows: Row[] = [];
    const id = (i: number) => `product-${(i * 37) % count + 1}`;
    for (const [route, at] of [
      ['GET /portal-api/guided-setup (fleet admin)', () => '/portal-api/guided-setup'],
      ['GET /portal-api/github-org-access', () => '/portal-api/github-org-access?org=acme'],
      ['GET /portal-api/fleet-budget', () => '/portal-api/fleet-budget'],
      ['GET /ui/products/:id (Flo working)', (i: number) => `/ui/products/${id(i)}`],
    ] as Array<[string, (i: number) => string]>) {
      const times: number[] = [];
      for (let i = 0; i < 6; i++) {
        const from = performance.now();
        const res = await fetch(base + at(i), { headers: { cookie } });
        await res.arrayBuffer();
        if (res.status !== 200) throw new Error(`${route} answered ${res.status}`);
        times.push(performance.now() - from);
      }
      rows.push({ products: count, route: `${route}, slow factory`, p50: pct(times, 0.5), p95: pct(times, 0.95) });
    }
    return rows;
  } finally {
    child.kill('SIGKILL');
    factory.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const all: Row[] = [];
for (const size of sizes) {
  all.push(...await measure(size));
  if (factoryDelay > 0) all.push(...await measureWithFactory(size));
}
if (process.argv.includes('--json')) console.log(JSON.stringify(all));
else {
  const cell = (r: Row | undefined) => (r ? `${r.p50.toFixed(1)} / ${r.p95.toFixed(1)}` : 'n/a');
  console.log(`| p50 / p95 in ms | ${sizes.map((s) => `${s} products`).join(' | ')} |\n|---|${sizes.map(() => '---').join('|')}|`);
  for (const route of new Set(all.map((r) => r.route))) console.log(`| \`${route}\` | ${sizes.map((s) => cell(all.find((r) => r.route === route && r.products === s))).join(' | ')} |`);
}
