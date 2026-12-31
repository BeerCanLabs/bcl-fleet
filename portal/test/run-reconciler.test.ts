// Run checks: unfinished factory runs are read without anyone signed in, and stuck, lost and unconfirmed runs raise one
// alert each (docs/flow-handoff.md, section 7). The factory is a local fake and the clock is moved by the test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { FactoryArchieRunner, type ArchieRunRecord } from '../src/intake/factory-archie.ts';
import { FactoryFlowRunner } from '../src/setup/factory-flow.ts';
import { SERVICE_READER } from '../src/setup/flow-run.ts';
import { StartAttempts } from '../src/setup/start-attempts.ts';
import { portalRuns, reconcilerSettings, RunReconciler, type RaisedAlert } from '../src/fleet/run-reconciler.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import '../../fleet/test/no-lookup.ts';

const MINUTE = 60_000;
const TOKEN = 'service-reader-value';

/** A clock the test moves. Timers fire when their time is reached. */
class TestClock {
  t = Date.parse('2026-12-27T10:00:00Z');
  timers: Array<{ at: number; job: () => void }> = [];
  now = () => this.t;
  after = (ms: number, job: () => void) => {
    const timer = { at: this.t + ms, job };
    this.timers.push(timer);
    return () => { this.timers = this.timers.filter((x) => x !== timer); };
  };
  /** Move on, letting each check that comes due finish. */
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((x) => x !== due);
      this.t = Math.max(this.t, due.at);
      due.job();
      await settle();
    }
    this.t = end;
  }
}
const settle = async () => { for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r)); };

async function setup(o: { token?: string | null; dataDir?: string } = {}) {
  const clock = new TestClock();
  const token = o.token === null ? undefined : o.token ?? TOKEN;
  const factory = {
    runs: new Map<string, Record<string, unknown>>(), reads: [] as Array<{ path: string; auth: string; method: string }>,
    down: false, list: null as unknown,
  };
  const fetchFake = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const auth = String((init?.headers as Record<string, string>).authorization);
    factory.reads.push({ path: url.pathname, auth, method: init?.method ?? 'GET' });
    if (factory.down) throw new Error('down');
    if (auth !== `Bearer ${TOKEN}`) return Response.json({}, { status: 401 });
    if (url.pathname === '/api/v1/runs' && factory.list) return Response.json(factory.list);
    const run = factory.runs.get(url.pathname.split('/').pop()!);
    return run ? Response.json(run) : Response.json({}, { status: 404 });
  }) as typeof fetch;
  const registry = new InMemoryProductRegistry();
  const { productId } = await registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' }, 10);
  const locks = new MapLockStore({ dataDir: o.dataDir });
  const archieRuns = new ArchieRunStore({ dataDir: o.dataDir });
  const archieRevisions = new ArchieRevisionStore({ dataDir: o.dataDir });
  const startAttempts = new StartAttempts({ dataDir: o.dataDir });
  const common = { factoryUrl: 'https://factory.example', sessions: new MemorySessionStore(), fetch: fetchFake, now: clock.now, startAttempts, serviceToken: () => token };
  const flow = new FactoryFlowRunner({ ...common, flowAgentId: 'acme-flow', registry });
  const archie = new FactoryArchieRunner({ ...common, archieAgentId: 'acme-archie' });
  const alerts: RaisedAlert[] = [];
  const lines: string[] = [];
  const finished: string[] = [];
  const make = () => new RunReconciler({
    runs: portalRuns({
      registry, locks, archieRuns, archieRevisions, flow, archie,
      finishRun: async (run) => { finished.push(run.runId); return archieRuns.put({ ...run, state: 'succeeded', progress: 'stored' }); },
    }),
    canRead: () => Boolean(token), onAlert: (a) => { alerts.push(a); }, log: (l) => lines.push(l), clock, intervalMs: 90_000,
  });
  const flo = (state = 'running', extra: object = {}) =>
    registry.recordFlowRun(productId, { runId: 'run-1', state: state as 'running', progress: 'Flo started.', startedBy: 'user:pat.po', ...extra });
  const floNow = async () => (await registry.get(productId))!.flowRun!;
  const submit = (extra: Partial<ArchieRunRecord> = {}) => archieRuns.put({
    sessionId: 's-1', productId, submittedBy: 'user:pat.po', runner: 'factory', archieAgentId: 'acme-archie', runId: 'run-9', state: 'running',
    progress: 'Archie started.', submittedAt: new Date(clock.t).toISOString(), updatedAt: '', ...extra,
  });
  return { clock, factory, registry, productId, locks, archieRuns, archieRevisions, startAttempts, flow, archie, alerts, lines, finished, make, flo, floNow, submit };
}

test('a run that finished is recorded although nobody is signed in and no page is open', async () => {
  const t = await setup();
  await t.flo();
  t.submit();
  t.factory.runs.set('run-1', { state: 'DONE', result: 'Shipped.' });
  t.factory.runs.set('run-9', { state: 'DONE', result: 'map' });
  const r = t.make();
  r.start();
  await t.clock.advance(0);
  assert.equal((await t.floNow()).state, 'succeeded');
  assert.equal((await t.floNow()).result, 'Shipped.');
  assert.deepEqual(t.finished, ['run-9']);
  assert.equal(t.archieRuns.get('s-1')!.state, 'succeeded');
  assert.ok(t.factory.reads.every((c) => c.method === 'GET' && c.auth === `Bearer ${TOKEN}`), 'reads only, as the service');
  const before = t.factory.reads.length;
  await t.clock.advance(10 * MINUTE);
  assert.equal(t.factory.reads.length, before, 'a finished run is not read again');
  await r.stop();
});

for (const [state, limit] of [['QUEUED', 30], ['STARTING', 15], ['WORKING', 360], ['BLOCKED_FOR_HUMAN', 30], ['BLOCKED_BUDGET_EXCEEDED', 30], ['BLOCKED_UNHEALTHY', 30]] as const) {
  test(`a run ${state} for more than ${limit} minutes is stuck and raises one alert`, async () => {
    const t = await setup();
    await t.flo();
    t.factory.runs.set('run-1', { state });
    const r = t.make();
    r.start();
    await t.clock.advance((limit - 1) * MINUTE);
    assert.notEqual((await t.floNow()).state, 'stuck');
    assert.equal(t.alerts.length, 0);
    await t.clock.advance(3 * MINUTE);
    const run = await t.floNow();
    assert.equal(run.state, 'stuck');
    assert.match(run.progress, new RegExp(`run-1 has been ${state} in the factory since 2026-12-27 10:00 UTC`));
    await t.clock.advance(60 * MINUTE);
    assert.equal(t.alerts.length, 1);
    assert.deepEqual([t.alerts[0]!.kind, t.alerts[0]!.runId, t.alerts[0]!.agent, t.alerts[0]!.productId], ['stuck', 'run-1', 'Flo', t.productId]);
    await r.stop();
  });
}

test('a stuck run that moves on is running again, and a new block is a new alert', async () => {
  const t = await setup();
  t.submit();
  const r = t.make();
  r.start();
  t.factory.runs.set('run-9', { state: 'BLOCKED_FOR_HUMAN' });
  await t.clock.advance(35 * MINUTE);
  assert.equal(t.archieRuns.get('s-1')!.state, 'stuck');
  t.factory.runs.set('run-9', { state: 'WORKING' });
  await t.clock.advance(3 * MINUTE);
  assert.equal(t.archieRuns.get('s-1')!.state, 'running');
  t.factory.runs.set('run-9', { state: 'BLOCKED_FOR_HUMAN' });
  await t.clock.advance(25 * MINUTE);
  assert.equal(t.alerts.length, 1, 'the time blocked is counted from the new block');
  await t.clock.advance(10 * MINUTE);
  assert.equal(t.alerts.length, 2);
  await r.stop();
});

test('a run the factory does not know (404) is lost after a second answer, raises one alert, and comes back if the factory finds it', async () => {
  const t = await setup();
  await t.flo();
  const r = t.make();
  r.start();
  await t.clock.advance(0);
  assert.equal((await t.floNow()).state, 'running', 'one 404 is not enough');
  await t.clock.advance(2 * MINUTE);
  assert.equal((await t.floNow()).state, 'lost');
  await t.clock.advance(30 * MINUTE);
  assert.deepEqual(t.alerts.map((a) => a.kind), ['lost']);
  t.factory.runs.set('run-1', { state: 'WORKING' });
  await t.clock.advance(2 * MINUTE);
  assert.equal((await t.floNow()).state, 'running');
  await r.stop();
});

test('without a service credential nothing is read, and age alone still raises the alert', async () => {
  const t = await setup({ token: null });
  t.submit({ state: 'queued', submittedAt: new Date(t.clock.t - 40 * MINUTE).toISOString() });
  await t.flo('running', { watch: { since: '2026-12-27T09:00:00.000Z', factoryState: 'BLOCKED_FOR_HUMAN', readAt: '2026-12-27T09:05:00.000Z' } });
  const r = t.make();
  r.start();
  await t.clock.advance(0);
  assert.equal(t.factory.reads.length, 0);
  assert.deepEqual(t.alerts.map((a) => [a.runId, a.kind]).sort(), [['run-1', 'stuck'], ['run-9', 'stuck']]);
  assert.match((await t.floNow()).progress, /last known to be BLOCKED_FOR_HUMAN, at 2026-12-27 09:05 UTC, and the portal has not been able to read it since/);
  assert.match(t.lines[0]!, /by age only/);
  await r.stop();
});

test('a run recorded before run checks existed gets its age counted from the first check', async () => {
  const t = await setup({ token: null });
  await t.flo();
  const r = t.make();
  r.start();
  await t.clock.advance(359 * MINUTE);
  assert.equal(t.alerts.length, 0);
  await t.clock.advance(3 * MINUTE);
  assert.equal(t.alerts.length, 1);
  await r.stop();
});

test('a factory that is down or refuses the credential changes nothing until the age limit', async () => {
  const t = await setup({ token: 'wrong-value' });
  await t.flo();
  const r = t.make();
  r.start();
  await t.clock.advance(5 * MINUTE);
  assert.equal((await t.floNow()).state, 'running');
  t.factory.down = true;
  await t.clock.advance(5 * MINUTE);
  assert.equal((await t.floNow()).state, 'running');
  await t.clock.advance(360 * MINUTE);
  assert.equal(t.alerts.length, 1);
  assert.doesNotMatch(JSON.stringify([t.lines, t.alerts, await t.floNow()]), /wrong-value/, 'the credential is never written down');
  await r.stop();
});

test('an unconfirmed start is found and followed when the factory lists it, else it raises an alert', async () => {
  const t = await setup();
  const send = () => t.startAttempts.start({ scope: 'go:x', agentId: 'acme-flow', now: t.clock.t, find: async () => null, send: async () => ({ status: 0 as const, sent: true }) });
  await send();
  await t.flo('unknown', { runId: '', watch: { since: new Date(t.clock.t).toISOString(), scope: 'go:x' } });
  const r = t.make();
  r.start();
  await t.clock.advance(14 * MINUTE);
  assert.equal(t.alerts.length, 0);
  await t.clock.advance(3 * MINUTE);
  assert.deepEqual(t.alerts.map((a) => a.kind), ['unknown']);
  assert.equal((await t.floNow()).state, 'unknown');
  t.factory.list = { runs: [{ runId: 'run-5', state: 'WORKING', input: { startKey: t.startAttempts.get('go:x')!.key } }] };
  t.factory.runs.set('run-5', { state: 'DONE', result: 'Built.' });
  await t.clock.advance(2 * MINUTE);
  assert.equal((await t.floNow()).runId, 'run-5');
  await t.clock.advance(2 * MINUTE);
  assert.equal((await t.floNow()).state, 'succeeded');
  await r.stop();
});

test('the go on a locked map and the product it belongs to are kept alike and raise one alert', async () => {
  const t = await setup();
  const flow = { runId: 'run-1', state: 'running' as const, progress: 'Flo started.', startedBy: 'user:pat.po', purpose: 'map-handoff' as const };
  t.locks.lock({ productId: t.productId, mapId: 'epic-1', revision: 1, approvedBy: 'user:pat.po', role: 'product_owner', lockedAt: '2026-12-27T09:00:00Z', flow });
  t.locks.lock({ productId: t.productId, mapId: 'epic-2', revision: 1, approvedBy: 'user:pat.po', role: 'product_owner', lockedAt: '2026-12-27T09:00:00Z', flow: { runId: '', state: 'queued', progress: 'Waiting for the go.', startedBy: '' } });
  await t.registry.recordFlowRun(t.productId, flow);
  t.factory.runs.set('run-1', { state: 'BLOCKED_FOR_HUMAN' });
  const r = t.make();
  r.start();
  await t.clock.advance(90 * MINUTE);
  assert.equal(t.alerts.length, 1);
  assert.equal(t.alerts[0]!.about, 'epic map epic-1');
  assert.equal(t.locks.get(t.productId, 'epic-1')!.flow.state, 'stuck');
  assert.equal((await t.floNow()).state, 'stuck');
  assert.equal(t.locks.get(t.productId, 'epic-2')!.flow.state, 'queued', 'a map waiting for the go is not a run');
  await r.stop();
});

test('a restart does not raise the same alert again', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'run-checks-'));
  const t = await setup({ dataDir });
  t.submit();
  t.factory.runs.set('run-9', { state: 'BLOCKED_FOR_HUMAN' });
  const r = t.make();
  r.start();
  await t.clock.advance(40 * MINUTE);
  await r.stop();
  assert.equal(t.alerts.length, 1);
  assert.equal(new ArchieRunStore({ dataDir }).get('s-1')!.state, 'stuck');
  const again = t.make();
  again.start();
  await t.clock.advance(40 * MINUTE);
  assert.equal(t.alerts.length, 1);
  await again.stop();
  for (const f of readdirSync(dataDir)) if (f.endsWith('.json')) assert.doesNotMatch(readFileSync(join(dataDir, f), 'utf8'), new RegExp(TOKEN));
});

test('a result a page view stored while the factory was read is kept', async () => {
  const t = await setup();
  await t.flo();
  const read = t.flow.refreshRun.bind(t.flow);
  t.flow.refreshRun = async (...args) => { const next = await read(...args); await t.flo('succeeded', { result: 'From the page.' }); return next; };
  t.factory.runs.set('run-1', { state: 'WORKING' });
  await t.make().check();
  assert.equal((await t.floNow()).result, 'From the page.');
});

test('starting twice runs one timer, checks never overlap, stop waits, and it starts again', async () => {
  const clock = new TestClock();
  let running = 0, most = 0, checks = 0;
  let release = () => {};
  const r = new RunReconciler({
    runs: async () => { checks += 1; running += 1; most = Math.max(most, running); await new Promise<void>((done) => { release = done; }); running -= 1; return []; },
    canRead: () => false, log: () => {}, clock, intervalMs: 90_000,
  });
  r.start();
  r.start();
  assert.equal(clock.timers.length, 1);
  await clock.advance(10 * MINUTE);
  void r.check();
  assert.equal(checks, 1, 'a slow check is not doubled');
  let stopped = false;
  const stopping = r.stop().then(() => { stopped = true; });
  await settle();
  assert.equal(stopped, false);
  release();
  await stopping;
  await settle();
  assert.equal(clock.timers.length, 0, 'no timer is left');
  r.start();
  await clock.advance(0);
  assert.equal(checks, 2);
  release();
  await r.stop();
  assert.equal(most, 1);
});

test('one run that cannot be checked does not stop the others, and a failure to list runs is logged', async () => {
  const lines: string[] = [];
  const saved: string[] = [];
  const run = (id: string, read: () => Promise<any>) => ({
    productId: 'p', agent: 'Flo' as const, about: 'x', run: { runId: id, state: 'running', progress: '' }, read,
    current: async () => ({ runId: id, state: 'running', progress: '' }), save: async () => { saved.push(id); },
  });
  await new RunReconciler({ runs: async () => [run('a', async () => { throw new Error('bad'); }), run('b', async () => ({ runId: 'b', state: 'succeeded', progress: '' }))], canRead: () => true, log: (l) => lines.push(l) }).check();
  assert.deepEqual(saved, ['b']);
  await new RunReconciler({ runs: async () => { throw new Error('disk'); }, canRead: () => true, log: (l) => lines.push(l) }).check();
  let looked = 0;
  await new RunReconciler({ runs: async () => { throw new Error('disk'); }, canRead: () => true, lostWork: async () => { looked++; }, log: (l) => lines.push(l) }).check();
  assert.equal(looked, 1, 'what comes after it is still done');
  assert.match(lines.join('\n'), /run a for p could not be checked \(bad\)[\s\S]*could not list runs \(disk\)/);
});

test('the service identity can read runs but never start one', async () => {
  const t = await setup();
  const product = (await t.registry.get(t.productId))!;
  await assert.rejects(t.flow.takeOverApprovedMap({ product, mapId: 'epic-1', revision: 1, authorization: SERVICE_READER }), /signed-in person/);
  assert.equal((await t.archie.start({ product, prd: 'A list.', authorization: SERVICE_READER })).state, 'failed');
  assert.ok(t.factory.reads.every((c) => c.method === 'GET'));
});

test('settings: defaults, off, limits, and a token file that is read again when it changes', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'service-token-')), 'token');
  writeFileSync(file, 'first\n');
  const s = reconcilerSettings({ PORTAL_FACTORY_SERVICE_TOKEN_FILE: file });
  assert.equal(s.intervalMs, 90_000);
  assert.equal(s.serviceToken(), 'first');
  writeFileSync(file, 'second\n');
  assert.equal(s.serviceToken(), 'second');
  assert.equal(reconcilerSettings({}).serviceToken(), undefined);
  assert.equal(reconcilerSettings({ PORTAL_RUN_CHECK_SECONDS: '0' }).intervalMs, 0);
  assert.equal(runLimits('WORKING=720').WORKING, 720);
  assert.throws(() => runLimits('RUNNING=5'), /not a state/);
  assert.throws(() => reconcilerSettings({ PORTAL_RUN_CHECK_SECONDS: 'soon' }), /number of seconds/);
});
