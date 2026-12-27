// A running portal lists approvals the grooming command-line tool records without a restart
// (docs/guided-setup.md, "A running portal lists approvals the grooming command-line tool records without a restart").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';

const serverTs = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const cliTs = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
const INSTR = 'I approve this epic and its map';
const id = 'pantry-list';
const P = '/api/products/' + id;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

async function startPortal(dataDir: string): Promise<{ base: string; child: ChildProcess }> {
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_TEST_CONTEXT: '', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dataDir, PORTAL_DEV_TYPED_LOGIN: '1' };
  delete env.PORTAL_FACTORY_URL;
  const child = spawn(process.execPath, [serverTs], { cwd: dataDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    if (child.exitCode !== null) break;
    try { await fetch(base + '/auth/login'); up = true; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  assert.ok(up, 'portal started');
  return { base, child };
}

async function stopPortal(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((r) => child.on('exit', () => r()));
}

async function signIn(base: string, principal: string): Promise<Record<string, string>> {
  const res = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ principal }), redirect: 'manual' });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  assert.ok(cookie, 'signed in as ' + principal);
  return { cookie, 'content-type': 'application/json' };
}

async function call(base: string, method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, text: await res.text() };
}

function run(args: string[]) {
  const r = spawnSync(process.execPath, [cliTs, ...args], { encoding: 'utf8', timeout: 30000 });
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const cliApprove = (dir: string, who = 'pat.po', role = 'product_owner', product = id) =>
  run(['approve', '--product', product, '--epic', '1', '--actor', who, '--role', role, '--instruction', INSTR, '--data', dir]);
const cliBreakdown = (dir: string) => run(['breakdown', '--product', id, '--epic', '1', '--data', dir]);

const prdFor = (p: string) => readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8').replace('product: pantry-list\n', 'product: ' + p + '\nrepo: acme/' + p + '\n');
const team = [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }];

type Listed = Record<string, string[]>;
const aj = (dir: string, p = id): Listed => {
  const s = (JSON.parse(readFileSync(join(dir, 'approvals.json'), 'utf8')) as { products: Record<string, { approvals: Record<string, Array<{ memberId: string }>> }> }).products[p]!;
  return Object.fromEntries(Object.entries(s.approvals).map(([k, v]) => [k, v.map((a) => a.memberId)]));
};
const rec = (dir: string, p = id): Listed => {
  const s = (JSON.parse(readFileSync(join(dir, 'grooming', p + '.json'), 'utf8')) as { approvals: { approvals: Record<string, Array<{ memberId: string }>> }; grooming: { breakdowns: Record<string, unknown> } });
  return Object.fromEntries(Object.entries(s.approvals.approvals).map(([k, v]) => [k, v.map((a) => a.memberId)]));
};
const breakdowns = (dir: string): string[] => Object.keys((JSON.parse(readFileSync(join(dir, 'grooming', id + '.json'), 'utf8')) as { grooming: { breakdowns: Record<string, unknown> } }).grooming.breakdowns);

/** Registers Pantry List (and optionally Second) and proposes grooming. warm: the portal that proposed keeps running. */
async function setup(warm: boolean, second = false) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-sees-cli-live-'));
  let portal = await startPortal(dir);
  const h = await signIn(portal.base, 'pat.po');
  assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: id, repos: ['acme/' + id], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
  assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', h, { prd: prdFor(id) })).status, 201);
  if (second) {
    assert.equal((await call(portal.base, 'POST', '/api/products', h, { name: 'second', repos: ['acme/second'], techLead: 'tl.lee', pm: 'pat.po', team })).status, 201);
    assert.equal((await call(portal.base, 'POST', '/api/products/second/grooming/propose', h, { prd: prdFor('second') })).status, 201);
    assert.equal((await call(portal.base, 'POST', '/api/products/second/grooming/epics/1/approve', h, { role: 'product_owner' })).status, 201);
  }
  if (!warm) { await stopPortal(portal.child); portal = await startPortal(dir); }
  return { dir, portal };
}

async function listed(portal: { base: string }, item: string, p = id): Promise<string[]> {
  const h = await signIn(portal.base, 'pat.po');
  const r = await call(portal.base, 'GET', '/api/products/' + p + '/items/' + item + '/approvals', h);
  assert.equal(r.status, 200, r.text);
  return (JSON.parse(r.text) as { approvals: Array<{ memberId: string }> }).approvals.map((a) => a.memberId);
}

async function afterRestart(dir: string, item: string): Promise<string[]> {
  const portal = await startPortal(dir);
  try { return await listed(portal, item); } finally { await stopPortal(portal.child); }
}

for (const warm of [false, true]) {
  const tag = warm ? 'warm' : 'cold';

  test(`(${tag}) a running portal lists an approval the command-line approve records while it runs`, async () => {
    const { dir, portal } = await setup(warm);
    try {
      assert.equal(cliApprove(dir).code, 0);
      assert.deepEqual(await listed(portal, 'epic-1'), ['pat.po']);
      assert.deepEqual(await listed(portal, 'map-1'), ['pat.po']);
    } finally { await stopPortal(portal.child); }
    assert.ok(!readdirSync(dir).some((f) => f.endsWith('.lock')), 'no lock left');
  });

  test(`(${tag}) a later portal write keeps the command-line approval: epic approve, item approve, propose again, version change`, async () => {
    for (const next of ['epic approve', 'item approve', 'propose again', 'version change'] as const) {
      const { dir, portal } = await setup(warm);
      try {
        assert.equal(cliApprove(dir).code, 0);
        const tl = await signIn(portal.base, 'tl.lee');
        const po = await signIn(portal.base, 'pat.po');
        if (next === 'epic approve') assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, { role: 'tech_lead' })).status, 201);
        if (next === 'item approve') assert.equal((await call(portal.base, 'POST', P + '/items/epic-1/approvals', tl, { role: 'tech_lead', version: 1 })).status, 201);
        if (next === 'propose again') assert.equal((await call(portal.base, 'POST', P + '/grooming/propose', po, { prd: prdFor(id) })).status, 201);
        if (next === 'version change') assert.equal((await call(portal.base, 'PUT', P + '/items/epic-1', po, { version: 2 })).status, 200);
        const want = next === 'epic approve' || next === 'item approve' ? ['pat.po', 'tl.lee'] : ['pat.po'];
        assert.deepEqual(await listed(portal, 'epic-1'), want, next);
        assert.deepEqual(aj(dir)['epic-1'], want, next + ' approvals.json');
        assert.ok((aj(dir)['map-1'] ?? []).includes('pat.po'), next + ' map-1 approvals.json');
      } finally { await stopPortal(portal.child); }
      assert.ok((await afterRestart(dir, 'epic-1')).includes('pat.po'), next + ' after restart');
    }
  });

  test(`(${tag}) the running portal's breakdown counts a command-line approval recorded while it runs`, async () => {
    const { dir, portal } = await setup(warm);
    try {
      assert.equal(cliApprove(dir).code, 0);
      const po = await signIn(portal.base, 'pat.po');
      assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/breakdown', po, {})).status, 200);
    } finally { await stopPortal(portal.child); }
  });

  test(`(${tag}) a later portal write keeps a breakdown the command-line breakdown recorded`, async () => {
    const { dir, portal } = await setup(warm);
    try {
      assert.equal(cliApprove(dir).code, 0);
      assert.equal(cliBreakdown(dir).code, 0);
      assert.deepEqual(breakdowns(dir), ['1']);
      const tl = await signIn(portal.base, 'tl.lee');
      assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, { role: 'tech_lead' })).status, 201);
      assert.deepEqual(breakdowns(dir), ['1']);
      const po = await signIn(portal.base, 'pat.po');
      const g = await call(portal.base, 'GET', P + '/grooming', po);
      assert.deepEqual(Object.keys((JSON.parse(g.text) as { breakdowns: Record<string, unknown> }).breakdowns), ['1']);
    } finally { await stopPortal(portal.child); }
    assert.deepEqual(breakdowns(dir), ['1']);
  });

  test(`(${tag}) the running portal lists a command-line approval recorded after a portal approval, and other products are unchanged`, async () => {
    const { dir, portal } = await setup(warm, true);
    try {
      const po = await signIn(portal.base, 'pat.po');
      assert.equal((await call(portal.base, 'POST', P + '/grooming/epics/1/approve', po, { role: 'product_owner' })).status, 201);
      const before = aj(dir, 'second');
      cliApprove(dir, 'tl.lee', 'tech_lead');
      assert.deepEqual(await listed(portal, 'epic-1'), ['pat.po', 'tl.lee']);
      assert.deepEqual(await listed(portal, 'map-1'), ['pat.po', 'tl.lee']);
      assert.deepEqual(aj(dir, 'second'), before);
      assert.deepEqual(await listed(portal, 'epic-1', 'second'), ['pat.po']);
    } finally { await stopPortal(portal.child); }
  });

  test(`(${tag}) concurrent portal and command-line approvals are all kept`, async () => {
    const { dir, portal } = await setup(warm, true);
    try {
      const tl = await signIn(portal.base, 'tl.lee');
      const po = await signIn(portal.base, 'pat.po');
      const rounds = 6;
      for (let i = 0; i < rounds; i++) {
        const cli = (args: string[]) => new Promise<number | null>((res) => {
          const c = spawn(process.execPath, [cliTs, ...args, '--data', dir], { stdio: 'ignore' });
          c.on('exit', (code) => res(code));
        });
        await Promise.all([
          cli(['approve', '--product', id, '--epic', '1', '--actor', 'pat.po', '--role', 'product_owner', '--instruction', INSTR]),
          call(portal.base, 'POST', P + '/grooming/epics/1/approve', tl, { role: 'tech_lead' }),
          call(portal.base, 'POST', P + '/items/map-1/approvals', po, { role: 'product_owner', version: 1 }),
          cli(['approve', '--product', 'second', '--epic', '1', '--actor', 'pat.po', '--role', 'product_owner', '--instruction', INSTR]),
          call(portal.base, 'POST', '/api/products/second/items/epic-1/approvals', tl, { role: 'tech_lead', version: 1 }),
        ]);
      }
      assert.equal((aj(dir)['epic-1'] ?? []).length, rounds * 2);
      assert.equal((aj(dir)['map-1'] ?? []).length, rounds * 3);
      assert.equal((rec(dir)['epic-1'] ?? []).length, rounds * 2);
      assert.equal((aj(dir, 'second')['epic-1'] ?? []).length, 1 + rounds * 2);
      assert.equal((await listed(portal, 'epic-1')).length, rounds * 2);
    } finally { await stopPortal(portal.child); }
    assert.equal((await afterRestart(dir, 'map-1')).length, 18);
  });
}

test('an approvals.json that becomes unreadable while the portal runs fails closed without the file path', async () => {
  const { dir, portal } = await setup(true);
  try {
    writeFileSync(join(dir, 'approvals.json'), '{ not json');
    const po = await signIn(portal.base, 'pat.po');
    for (const [m, path, body] of [['GET', P + '/items/epic-1/approvals', undefined], ['POST', P + '/grooming/epics/1/approve', { role: 'product_owner' }]] as const) {
      const r = await call(portal.base, m, path, po, body);
      assert.equal(r.status, 500, r.text);
      assert.equal((JSON.parse(r.text) as { error: string }).error, 'approvals_file_unreadable');
      assert.ok(!r.text.includes(dir), 'no file path');
    }
    assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), '{ not json');
    assert.equal(portal.child.exitCode, null, 'portal keeps running');
  } finally { await stopPortal(portal.child); }
});

test('a data folder made only by the command-line tool gets no approvals.json and no lock file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-only-live-'));
  writeFileSync(join(dir, 'team.yaml'), '- id: pat.po\n  role: product_owner\n- id: tl.lee\n  role: tech_lead\n');
  writeFileSync(join(dir, 'PRD.md'), prdFor(id));
  assert.equal(run(['propose', join(dir, 'PRD.md'), '--product', id, '--team', join(dir, 'team.yaml'), '--data', dir]).code, 0);
  assert.equal(cliApprove(dir).code, 0);
  assert.equal(cliBreakdown(dir).code, 0);
  assert.ok(!existsSync(join(dir, 'approvals.json')));
  assert.ok(!existsSync(join(dir, 'approvals.json.lock')));
});

test('a portal write that cannot get approvals.json.lock within the wait answers 500 approvals_lock_timeout without the file path', async () => {
  const { dir, portal } = await setup(true);
  const lock = join(dir, 'approvals.json.lock');
  const holder = spawn('sh', ['-c', `echo $$ > '${lock}'; exec sleep 60`]);
  try {
    await new Promise((r) => setTimeout(r, 300));
    const before = readFileSync(join(dir, 'approvals.json'), 'utf8');
    const tl = await signIn(portal.base, 'tl.lee');
    for (const [m, path, body] of [['POST', P + '/grooming/epics/1/approve', { role: 'tech_lead' }], ['POST', P + '/items/epic-1/approvals', { role: 'tech_lead', version: 1 }], ['PUT', P + '/items/epic-1', { version: 2 }]] as const) {
      const r = await call(portal.base, m, path, tl, body);
      assert.equal(r.status, 500, r.text);
      assert.equal((JSON.parse(r.text) as { error: string }).error, 'approvals_lock_timeout');
      assert.ok(!r.text.includes(dir), 'no file path');
    }
    assert.equal(readFileSync(join(dir, 'approvals.json'), 'utf8'), before, 'nothing recorded');
    assert.equal(readFileSync(lock, 'utf8').trim(), String(holder.pid), 'lock left to the process that holds it');
  } finally {
    holder.kill('SIGKILL');
    await stopPortal(portal.child);
  }
});
