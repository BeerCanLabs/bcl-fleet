// A file in the data folder that is not valid JSON: the answer names the file and never quotes it (docs/guided-setup.md,
// "A damaged file is named, never quoted").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readEnvironment, readInfra } from '../../thanos/src/record.ts';
import { previewSettings } from '../../thanos/src/previews.ts';
import { saveProductEnvironment } from '../src/setup/thanos-env.ts';
import { FileAdminSettingsStore } from '../src/admin/store.ts';
import { FileApprovalStore } from '../src/approval/store.ts';
import { FileConfigStore, InMemoryConfigStore } from '../src/config/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { DamagedFileError, readKeptJson } from '../src/kept-file.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { signedInAs } from './helpers/signed-in.ts';
import { draftsWithOwnMaps, OWN_EPIC_MAP } from './fixtures/own-maps.ts';

const SECRET = 'private-words';
function damaged(file: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'damaged-'));
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), SECRET);
  return dir;
}

test('every store names its damaged file and does not say what is in it', async () => {
  const cases: Array<[string, (dir: string) => unknown]> = [
    ['map-locks/shop.json', (d) => new MapLockStore({ dataDir: d }).list('shop')],
    ['map-revisions/shop.json', (d) => new MapRevisionStore({ dataDir: d }).stored('shop', 'epic-1')],
    ['map-comments/shop.json', (d) => new MapCommentStore({ dataDir: d }).list('shop', 'epic-1', [{ id: 'a', role: 'r' }], 'a')],
    ['drafts.json', (d) => new DraftStore({ dataDir: d })],
    ['shop.config.json', (d) => new FileConfigStore(d).latest('shop')],
    ['environments/shop.json', (d) => readEnvironment(d, 'shop')],
    ['environments/shop/previews.json', (d) => previewSettings(d, 'shop')],
    ['environments/shop/infra/test.json', (d) => readInfra(d, 'shop', 'test')],
    ['fleet-settings.json', (d) => new FileAdminSettingsStore(d).get()],
  ];
  for (const [file, read] of cases) {
    const dir = damaged(file);
    await assert.rejects(async () => read(dir), (err: unknown) => {
      assert.ok(err instanceof DamagedFileError, `${file}: ${String(err)}`);
      assert.ok(err.message.startsWith(`the file ${file} is damaged`), err.message);
      assert.ok(!err.message.includes(dir), 'without the path');
      assert.doesNotMatch(String(err.stack) + JSON.stringify(err), new RegExp(SECRET));
      return true;
    });
    assert.equal(readFileSync(join(dir, file), 'utf8'), SECRET, 'left as it is');
  }
});

test('a damaged infrastructure record is not quoted when an environment is saved over it', async () => {
  const dir = damaged('environments/shop/infra/test.json');
  const record = { product: 'shop', environment: 'test', cloud: 'aws', account: '123456789012', region: 'us-east-1', credentialRef: 'aws-default', protectData: true };
  writeFileSync(join(dir, 'environments', 'shop.json'), JSON.stringify(record));
  await assert.rejects(saveProductEnvironment(dir, 'shop', { ...record, protectData: false } as never), (err: unknown) => err instanceof DamagedFileError && /environments\/shop\/infra\/test\.json/.test(err.message));
});

test('a portal that does not start with a damaged file does not quote it either', () => {
  const dir = damaged('x.json');
  assert.throws(() => readKeptJson(join(dir, 'x.json')), (err: Error) => /x\.json cannot be read as JSON/.test(err.message) && !err.message.includes(SECRET));
  const approvals = damaged('approvals.json');
  assert.throws(() => new FileApprovalStore(approvals), (err: Error) => /approvals\.json cannot be read as JSON/.test(err.message) && !err.message.includes(SECRET));
});

test('the person who asks is told which file is damaged, as a page and as data', async () => {
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'pat.po', pm: 'pat.po' });
  const dir = damaged('map-locks/shop.json');
  const server = createPortal({ registry, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', drafts: draftsWithOwnMaps('shop'), locks: new MapLockStore({ dataDir: dir }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetch = signedInAs('pat.po');
  try {
    for (const path of ['/ui/products/shop/maps', `/ui/products/shop/maps/${OWN_EPIC_MAP}`]) {
      const res = await fetch(base + path);
      const text = await res.text();
      assert.equal(res.status, 500, path);
      assert.deepEqual((JSON.parse(text) as { error: string }).error, 'data_file_damaged');
      assert.match(text, /map-locks\/shop\.json/);
      assert.doesNotMatch(text, new RegExp(SECRET));
    }
  } finally { server.close(); }
});
