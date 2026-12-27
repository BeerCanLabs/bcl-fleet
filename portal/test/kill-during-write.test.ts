// Saved data survives a portal that is killed in the middle of a write: every file still reads, and every change that
// was answered is in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileApprovalStore } from '../src/approval/store.ts';
import { FileConfigStore } from '../src/config/store.ts';
import { FileKnownPeopleStore } from '../src/setup/known-people.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { ProductDraftStore } from '../src/product-drafts.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { FileProductRegistry } from '../src/registry/product.ts';
import { FileSmallWorkStore } from '../src/triage/store.ts';

const src = (p: string) => JSON.stringify(new URL(`../src/${p}`, import.meta.url).href);

// Each writer saves one more change, then says so. The padding makes each write long enough to be cut short.
const WRITERS: Record<string, { code: string; count: (dir: string) => number | Promise<number> }> = {
  comments: {
    code: `import { MapCommentStore } from ${src('maps/comments.ts')};
      const s = new MapCommentStore({ dataDir }); const team = [{ id: 'a', role: 'r' }];
      save = (i) => s.add({ productId: 'p', mapId: 'm', team, actor: 'a', target: { kind: 'demo', id: 'x' }, text: pad.slice(0, 1900) + i });`,
    count: (dir) => new MapCommentStore({ dataDir: dir }).list('p', 'm', [{ id: 'a', role: 'r' }], 'a').length,
  },
  revisions: {
    code: `import { MapRevisionStore } from ${src('maps/revisions.ts')};
      const s = new MapRevisionStore({ dataDir }); save = (i) => s.record({ productId: 'p', mapId: 'm', data: { pad, i }, summary: [] });`,
    count: (dir) => new MapRevisionStore({ dataDir: dir }).stored('p', 'm').length,
  },
  locks: {
    code: `import { MapLockStore } from ${src('maps/lock.ts')};
      const s = new MapLockStore({ dataDir }); save = (i) => s.lock({ productId: 'p', mapId: 'm' + i, revision: 1, approvedBy: pad, role: 'r', lockedAt: '', flow: {} });`,
    count: (dir) => { let n = 0; const s = new MapLockStore({ dataDir: dir }); while (s.get('p', 'm' + n)) n++; return n; },
  },
  drafts: {
    code: `import { ProductDraftStore } from ${src('product-drafts.ts')};
      const s = new ProductDraftStore(dataDir); save = (i) => s.publishFromArchie({ productId: 'p', sessionId: 's', actor: 'a', prdTitle: pad, runId: 'r' + i, initiative: null, epics: [] });`,
    count: (dir) => new ProductDraftStore(dir).history('p').length,
  },
  sessions: {
    code: `import { ArchieIntakeStore } from ${src('intake/store.ts')};
      const s = new ArchieIntakeStore({ dataDir }); save = () => s.open({ productId: 'p', productName: 'P', actor: 'a', prd: pad });`,
    count: (dir) => new ArchieIntakeStore({ dataDir: dir }).listForProduct('p', 'a').length,
  },
  approvals: {
    code: `import { FileApprovalStore } from ${src('approval/store.ts')};
      const s = new FileApprovalStore(dataDir); for (let i = 0; i < 400; i++) s.putItem('other', 'x' + i, 1); save = (i) => s.putItem('p', 'i' + i, 1);`,
    count: (dir) => { let n = 0; const s = new FileApprovalStore(dir); while (s.getItem('p', 'i' + n)) n++; return n; },
  },
  'small work': {
    code: `import { FileSmallWorkStore } from ${src('triage/store.ts')};
      const s = new FileSmallWorkStore(dataDir); save = (i) => s.put({ id: 'w' + i, repo: 'o/r', title: pad, productId: 'p', productSource: 'registered', status: 'triaged', inBacklog: true, createdAt: '' });`,
    count: async (dir) => (await new FileSmallWorkStore(dir).list()).length,
  },
  products: {
    code: `import { FileProductRegistry } from ${src('registry/product.ts')};
      const s = new FileProductRegistry(dataDir); save = (i) => s.register({ name: 'P ' + i + 'x', repos: ['o/r' + i], techLead: 'a', pm: 'a', purpose: pad.slice(0, 290) });`,
    count: async (dir) => (await new FileProductRegistry(dir).list()).length,
  },
  config: {
    code: `import { FileConfigStore } from ${src('config/store.ts')};
      const s = new FileConfigStore(dataDir); save = (i) => s.put('product', { review: { juror_count: 1 } }, pad);`,
    count: async (dir) => (await new FileConfigStore(dir).history('product')).length,
  },
};

const child = (dir: string, code: string, killAfterMs: number) => new Promise<{ acked: number; errors: string }>((resolve) => {
  const file = join(dir, 'writer.ts');
  writeFileSync(file, `import { writeSync } from 'node:fs';\nconst dataDir = ${JSON.stringify(join(dir, 'data'))};\nconst pad = 'word '.repeat(4000);\nlet save: (i: number) => unknown;\n${code}\nfor (let i = 0; ; i++) { await save(i); writeSync(1, 'x'); }\n`);
  const p = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
  let acked = 0;
  let errors = '';
  p.stdout.on('data', (c: Buffer) => {
    if (!acked) setTimeout(() => p.kill('SIGKILL'), killAfterMs);
    acked += c.length;
  });
  p.stderr.on('data', (c: Buffer) => { errors += c.toString(); });
  p.on('close', () => resolve({ acked, errors }));
});

for (const [name, w] of Object.entries(WRITERS)) {
  test(`killed while writing ${name}: the file reads, and every saved change is in it`, { timeout: 60_000 }, async () => {
    // Several kills, each at another moment.
    await Promise.all([150, 211, 307, 389].map(async (ms) => {
      const dir = mkdtempSync(join(tmpdir(), 'portal-kill-'));
      try {
        mkdirSync(join(dir, 'data'));
        const { acked, errors } = await child(dir, w.code, ms);
        assert.ok(acked > 0, `nothing was written: ${errors}`);
        const kept = await w.count(join(dir, 'data'));
        assert.ok(kept === acked || kept === acked + 1, `${acked} changes were saved and ${kept} were kept`);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }));
  });
}

test('two settings saved at once are both kept, and no temporary file is left', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-kill-'));
  try {
    const configs = new FileConfigStore(dir);
    const saved = await Promise.all(Array.from({ length: 10 }, (_, i) => configs.put('product', { review: { juror_count: i % 5 } }, `user:${i}`)));
    assert.deepEqual(saved.map((v) => v.version).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal((await configs.history('product')).length, 10);
    const people = new FileKnownPeopleStore(dir);
    await Promise.all(Array.from({ length: 10 }, (_, i) => people.add(`user:${i}`)));
    assert.equal((await new FileKnownPeopleStore(dir).list()).length, 10);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('drafts kept in one file by an earlier portal are read, and that file is left as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'portal-kill-'));
  let run = 0; // each publish is another run: one run's map is published once
  const add = (s: DraftStore, productId: string) => s.publishFromArchie({ productId, sessionId: 's', actor: 'a', prdTitle: 'T', runId: 'r' + run++, initiative: null, epics: [] });
  try {
    const old = new DraftStore();
    add(old, 'one'); add(old, 'one'); add(old, 'two');
    const text = JSON.stringify({ drafts: [...old.history('one'), ...old.history('two')] });
    writeFileSync(join(dir, 'drafts.json'), text);
    assert.equal(add(new ProductDraftStore(dir), 'one').revision, 3);
    const again = new ProductDraftStore(dir);
    assert.deepEqual([again.history('one').length, again.history('two').length], [3, 1]);
    assert.deepEqual(again.history('one').map((d) => d.revision), [1, 2, 3]);
    assert.equal(again.current('two')?.revision, 1);
    assert.equal(again.get('nobody', 1), null);
    assert.equal(readFileSync(join(dir, 'drafts.json'), 'utf8'), text);
    assert.deepEqual(readdirSync(join(dir, 'drafts')), ['one']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
