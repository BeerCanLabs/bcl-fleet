import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileProductRegistry, RegistryFileError } from '../src/registry/product.ts';

const ok = { name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po' };
const dir = () => mkdtempSync(join(tmpdir(), 'registry-file-'));

test('registered products are written to products.json and loaded again by a new registry', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  await a.setTeam('pantry-list', [{ id: 'user:pat.po', role: 'product_owner' }, { id: 'user:tl.lee', role: 'tech_lead' }]);
  await a.recordFlowRun('pantry-list', { runId: 'run-1', state: 'succeeded', progress: 'done', startedBy: 'user:pat.po' });
  const b = new FileProductRegistry(d);
  const p = await b.get('pantry-list');
  assert.equal(p?.name, 'Pantry List');
  assert.equal(p?.team.length, 2);
  assert.equal(p?.flowRun?.runId, 'run-1');
  assert.deepEqual(await b.productForRepo('Example-Org/Pantry-List'), { productId: 'pantry-list' });
  assert.deepEqual(await b.listIds(), ['pantry-list']);
  assert.deepEqual(readdirSync(d), ['products.json']);
});

test('a brand-new product keeps its claimed repo across a restart', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register({ ...ok, name: 'New Site', repos: [], kind: 'new' });
  await a.claimRepo('new-site', 'example-org/new-site');
  await a.recordNewProductSetup('new-site', { board: 'example-org/projects/1', boardUrl: 'https://github.com/orgs/example-org/projects/1', sdlcCommit: 'abc123', appVisibility: { cody: true, rev: true } });
  const b = new FileProductRegistry(d);
  const p = await b.get('new-site');
  assert.deepEqual(p?.repos, ['example-org/new-site']);
  assert.equal(p?.board, 'example-org/projects/1');
  assert.deepEqual(await b.productForRepo('example-org/new-site'), { productId: 'new-site' });
});

test('no file yet means no registered products', async () => {
  const r = new FileProductRegistry(dir());
  assert.deepEqual(await r.list(), []);
});

test('an unreadable products file fails plainly and is left unchanged', async () => {
  for (const [content, why] of [['{not json', /not valid JSON/], ['{"items": []}', /does not hold a list of products/], ['{"products": [{"name": "x"}]}', /not a product record/]] as const) {
    const d = dir();
    writeFileSync(join(d, 'products.json'), content);
    assert.throws(() => new FileProductRegistry(d), (e: unknown) => e instanceof RegistryFileError && why.test(e.message) && /did not start/.test(e.message));
    assert.equal(readFileSync(join(d, 'products.json'), 'utf8'), content);
  }
  const d = dir();
  mkdirSync(join(d, 'products.json'));
  assert.throws(() => new FileProductRegistry(d), RegistryFileError);
});

test('a refused registration is not written', async () => {
  const d = dir();
  const a = new FileProductRegistry(d);
  await a.register(ok);
  await assert.rejects(a.register({ ...ok, name: 'Other' }), /already claimed/);
  assert.equal(JSON.parse(readFileSync(join(d, 'products.json'), 'utf8')).products.length, 1);
});

test('the running portal does not start on an unreadable products file', () => {
  const d = dir();
  writeFileSync(join(d, 'products.json'), '{broken');
  const run = spawnSync(process.execPath, ['src/server.ts'], { cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, PORTAL_DATA_DIR: d, PORTAL_PORT: '0' }, encoding: 'utf8', timeout: 20000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /registered products file .*products\.json cannot be used: it is not valid JSON/);
  assert.equal(readFileSync(join(d, 'products.json'), 'utf8'), '{broken');
});
