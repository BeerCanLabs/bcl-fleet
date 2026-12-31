// One go starts one run, even when the factory's answer to a start is lost, and a session's refresh token is used
// once at a time (docs/flow-handoff.md, section 6). The factory here is a local fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { FactoryFlowRunner } from '../src/setup/factory-flow.ts';
import { FactoryArchieRunner } from '../src/intake/factory-archie.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { StartAttempts } from '../src/setup/start-attempts.ts';
import { VENDORED_DIR } from '../../fleet/intent-map-source.ts';

interface Fake { answers?: 'late' | 'lost' | 'normal' | number; keys?: boolean; lists?: boolean; listsWithoutKeys?: boolean }

async function factory(o: Fake) {
  const opts = { ...o };
  const runs: Array<Record<string, any>> = [];
  const wakes: Array<{ key: string; input: any; auth: string }> = [];
  const refreshes: string[] = [];
  const valid = new Set(['tok-0']);
  let refreshToken = 'rt-0';
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    let raw = '';
    for await (const c of req) raw += c;
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/token') {
      const given = new URLSearchParams(raw).get('refresh_token')!;
      refreshes.push(given);
      await new Promise((r) => setTimeout(r, 30));
      if (given !== refreshToken) return json(400, { error: 'invalid_grant' }); // each refresh token works once
      const n = refreshes.length;
      refreshToken = `rt-${n}`;
      valid.add(`tok-${n}`);
      return json(200, { access_token: `tok-${n}`, refresh_token: refreshToken, expires_in: 600 });
    }
    const auth = String(req.headers.authorization).replace('Bearer ', '');
    if (!valid.has(auth)) return json(401, {});
    if (url.pathname.endsWith('/wake')) {
      const key = String(req.headers['idempotency-key'] ?? '');
      const { input } = JSON.parse(raw);
      wakes.push({ key, input, auth });
      if (typeof opts.answers === 'number' && opts.answers < 500) return json(opts.answers, {});
      let run = opts.keys ? runs.find((r) => r.key === key) : undefined;
      if (!run) { run = { runId: `run-${runs.length + 1}`, state: 'WORKING', key, input }; runs.push(run); }
      if (opts.answers === 'lost') return void res.destroy();
      if (opts.answers === 'late') await new Promise((r) => setTimeout(r, 400));
      if (typeof opts.answers === 'number') return json(opts.answers, {});
      return json(202, { runId: run.runId, state: run.state });
    }
    if (url.pathname === '/api/v1/runs' && (opts.lists || opts.listsWithoutKeys)) {
      return json(200, { runs: runs.map((r) => ({ runId: r.runId, state: r.state, ...(opts.lists ? { input: r.input } : {}) })) });
    }
    return json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, opts, runs, wakes, refreshes, valid, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setup(o: Fake, extra: { attempts?: StartAttempts; expired?: boolean } = {}) {
  const f = await factory(o);
  const clock = { now: Date.parse('2026-12-27T10:00:00Z') };
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat.po', {
    accessToken: 'tok-0', refreshToken: 'rt-0', clientId: 'c', tokenEndpoint: f.url + '/token', resource: f.url,
    ...(extra.expired ? { expiresAt: clock.now - 1 } : {}),
  });
  const registry = new InMemoryProductRegistry();
  const product = await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' }, 10) as Product;
  const attempts = extra.attempts ?? new StartAttempts();
  // Short only where an answer is to come too late; elsewhere a busy machine must not look like a silent factory.
  const common = { factoryUrl: f.url, sessions, timeoutMs: o.answers === 'late' ? 150 : 10_000, findInstalled: false, now: () => clock.now, startAttempts: attempts };
  const flow = new FactoryFlowRunner({ ...common, flowAgentId: 'acme-flow', registry });
  const archie = new FactoryArchieRunner({
    ...common, archieAgentId: 'acme-archie',
    resolveIntentMap: async () => ({ copy: { commit: 'c'.repeat(40), version: '3.0.0', label: '3.0.0', dir: VENDORED_DIR, origin: 'vendored' }, upToDate: true, vendoredCommit: 'c'.repeat(40), checked: true }),
  });
  const authorization = { principal: 'user:pat.po', sessionId: session.id };
  const go = () => flow.takeOverApprovedMap({ product, mapId: 'epic-1', revision: 1, authorization });
  const prd = (text = 'A pantry list.') => archie.start({ product, prd: text, authorization });
  return { f, clock, sessions, session, product, attempts, flow, archie, authorization, go, prd, registry };
}

for (const answers of ['late', 'lost', 504] as const) {
  test(`a start the factory accepted but whose answer was ${answers} is recorded as unknown, not as not started`, async () => {
    const t = await setup({ answers });
    try {
      for (const r of [await t.go(), await t.prd()]) {
        assert.equal(r.state, 'unknown');
        assert.equal(r.runId, '');
        assert.match(r.progress, /cannot tell whether (Flo|Archie) started/);
      }
    } finally { t.f.server.close(); }
  });
}

test('a second go after a lost answer starts no second run, although the factory ignores the key and lists no runs', async () => {
  const t = await setup({ answers: 'lost' });
  try {
    await t.go();
    await t.prd();
    t.f.opts.answers = 'normal';
    const second = await t.go();
    assert.equal(second.state, 'unknown');
    assert.match(second.progress, /did not start another run/);
    assert.equal((await t.prd()).state, 'unknown');
    assert.equal(t.f.runs.length, 2, 'one Flo run and one Archie run');
    assert.equal((await t.prd('A different PRD.')).state, 'running', 'a different PRD is a different start');

    t.clock.now += 15 * 60_000;
    const later = await t.go();
    assert.equal(later.state, 'running', 'after the wait the owner can start again');
    const goKeys = t.f.wakes.filter((w) => w.input.event.type === 'phase-start').map((w) => w.key);
    assert.equal(goKeys.length, 2);
    assert.equal(goKeys[0], goKeys[1], 'the retry carries the same key');
  } finally { t.f.server.close(); }
});

test('a second go finds the run the first one started when the factory lists runs', async () => {
  const t = await setup({ answers: 'lost', lists: true });
  try {
    await t.go();
    await t.prd();
    const [flow, archie] = [await t.go(), await t.prd()];
    assert.deepEqual([flow.runId, flow.state, archie.runId, archie.state], ['run-1', 'running', 'run-2', 'running']);
    assert.equal(flow.purpose, 'map-handoff');
    assert.equal(t.f.wakes.length, 2, 'nothing was woken again');
  } finally { t.f.server.close(); }
});

test('a run list that does not say which start a run came from does not settle it', async () => {
  const t = await setup({ answers: 'lost', listsWithoutKeys: true });
  try {
    await t.go();
    assert.equal((await t.go()).state, 'unknown');
    assert.equal(t.f.wakes.length, 1);
  } finally { t.f.server.close(); }
});

test('the wait survives a portal restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'start-attempts-'));
  const t = await setup({ answers: 'lost' }, { attempts: new StartAttempts({ dataDir }) });
  try {
    await t.go();
    const restarted = new StartAttempts({ dataDir });
    const flow = new FactoryFlowRunner({ factoryUrl: t.f.url, sessions: t.sessions, flowAgentId: 'acme-flow', registry: t.registry, findInstalled: false, now: () => t.clock.now, startAttempts: restarted });
    const again = await flow.takeOverApprovedMap({ product: t.product, mapId: 'epic-1', revision: 1, authorization: t.authorization });
    assert.equal(again.state, 'unknown');
    assert.equal(t.f.wakes.length, 1);
  } finally { t.f.server.close(); }
});

test('a refusal is certain: the next go starts at once with a new key', async () => {
  const t = await setup({ answers: 409 });
  try {
    assert.equal((await t.go()).state, 'failed');
    t.f.opts.answers = 'normal';
    assert.equal((await t.go()).state, 'running');
    assert.notEqual(t.f.wakes[0]!.key, t.f.wakes[1]!.key);
    assert.match(t.f.wakes[1]!.key, /^[0-9a-f-]{36}$/);
    assert.equal(t.f.wakes[1]!.input.startKey, t.f.wakes[1]!.key);
  } finally { t.f.server.close(); }
});

test('a factory that cannot be connected to never got the start, so it is failed', async () => {
  const t = await setup({});
  await new Promise<void>((r) => t.f.server.close(() => r()));
  assert.equal((await t.go()).state, 'failed');
  assert.equal((await t.prd()).state, 'failed');
});

test('the same start asked for twice at once wakes the agent once', async () => {
  const t = await setup({});
  try {
    const [a, b] = await Promise.all([t.go(), t.go()]);
    assert.equal(a.runId, b.runId);
    assert.equal(t.f.wakes.length, 1);
  } finally { t.f.server.close(); }
});

test('an expired token is refreshed once for a session, whoever asks', async () => {
  const t = await setup({}, { expired: true });
  try {
    const results = await Promise.all([t.go(), t.prd(), t.prd('Another PRD.'), t.archie.readRun('run-1', t.authorization)]);
    assert.deepEqual(results.slice(0, 3).map((r) => (r as { state: string }).state), ['running', 'running', 'running']);
    assert.deepEqual(t.f.refreshes, ['rt-0']);
    assert.equal(t.sessions.get(t.session.id)!.factoryGrant!.refreshToken, 'rt-1');
  } finally { t.f.server.close(); }
});

test('calls refused together (401) share one refresh, and a sign-out during it is kept', async () => {
  const t = await setup({});
  try {
    t.f.valid.clear();
    const both = await Promise.all([t.go(), t.prd()]);
    assert.deepEqual(both.map((r) => r.state), ['running', 'running']);
    assert.deepEqual(t.f.refreshes, ['rt-0']);
    t.f.valid.clear();
    const reading = t.archie.readRun('run-1', t.authorization);
    t.sessions.delete(t.session.id);
    await reading;
    assert.equal(t.sessions.get(t.session.id), null);
  } finally { t.f.server.close(); }
});

test('the same PRD submitted twice at once starts one Archie run, and its map is published once', async () => {
  const t = await setup({});
  try {
    const [a, b] = await Promise.all([t.prd(), t.prd()]);
    assert.equal(a.runId, b.runId);
    assert.equal(t.f.wakes.length, 1);
    const drafts = new DraftStore();
    const publish = () => drafts.publishFromArchie({ productId: 'p', sessionId: 's', actor: 'u', prdTitle: 'x', runId: a.runId, initiative: null, epics: [{ epicNumber: 1, json: { epic: { title: 'One' } } }] });
    assert.equal(publish().revision, publish().revision);
    assert.equal(drafts.history('p').length, 1);
  } finally { t.f.server.close(); }
});

test('a wake the caller may not make (403) is a plain failure, and nothing retries it', async () => {
  const t = await setup({ answers: 403 });
  try {
    const r = await t.go();
    assert.equal(r.state, 'failed');
    assert.match(r.failure!, /The factory refused: you are not allowed to start Flo \(acme-flow\)/);
    assert.equal(t.f.wakes.length, 1);
  } finally { t.f.server.close(); }
});

test('reading an unchanged run writes nothing, and updatedAt stays the time of the last change', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'quiet-'));
  const intake = new ArchieIntakeStore({ dataDir });
  const session = intake.open({ productId: 'p', productName: 'P', actor: 'u', prd: 'A list.', runner: 'factory', archieReply: 'Working.' });
  const runs = new ArchieRunStore({ dataDir });
  const record = { sessionId: 's', productId: 'p', submittedBy: 'u', runner: 'factory' as const, archieAgentId: 'a', runId: 'r', state: 'running' as const, progress: 'x', submittedAt: '', updatedAt: '', watch: { since: '2026-12-27T10:00:00Z', readAt: '2026-12-27T10:00:00Z' } };
  const first = runs.put(record);
  const revisions = new ArchieRevisionStore({ dataDir });
  const sent = { ...record, id: 'v', mapId: 'epic-1', fromRevision: 1, sentBy: 'u', commentIds: [], sentAt: '' };
  revisions.put(sent);
  const files = ['archie-sessions.json', 'archie-runs.json', 'archie-revisions.json'].map((f) => join(dataDir, f));
  for (const f of files) rmSync(f);
  intake.setArchieReply(session.id, 'Working.');
  assert.equal(runs.put({ ...record, updatedAt: 'later', watch: { ...record.watch, readAt: '2026-12-27T10:01:00Z' } }).updatedAt, first.updatedAt);
  revisions.put(sent);
  assert.deepEqual(files.filter((f) => existsSync(f)), []);
  intake.setArchieReply(session.id, 'Done.');
  runs.put({ ...record, state: 'succeeded' });
  revisions.put({ ...sent, state: 'succeeded' });
  assert.deepEqual(files.filter((f) => existsSync(f)), files);
});
