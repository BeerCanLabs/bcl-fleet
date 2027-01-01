// Archie's run ends without what was asked for: the portal starts him again by itself, twice at most, and then asks a person
// (docs/archie-intent-map.md, section 12, "When an answer does not come"). The factory is a stand-in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { IdeaChatStore } from '../src/intake/idea-chat.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { FileProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { StartAttempts } from '../src/setup/start-attempts.ts';
import { factorySignIn, fakeFactory, type FactoryOpts } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { wokenWith } from './helpers/woken-with.ts';
import '../../fleet/test/no-lookup.ts';

const PAT = 'user:pat.po', SAM = 'user:sam.dev';
const NO_STEPS = { reply: 'I could not finish that within the steps I am allowed.' };
const reply = (block: unknown) => ({ reply: `Done.\n\n\`\`\`json\n${JSON.stringify(block)}\n\`\`\`\n` });
const epic = (change: (m: any) => void = () => {}) => {
  const map = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-18-grooming.json', import.meta.url), 'utf8'));
  delete map.epic.repo;
  change(map);
  return map;
};
const drawn = (change?: (m: any) => void) => reply({ intentMap: { initiative: null, epics: [epic(change)] } });

/** `reads`: the checks have a service credential. `checks`: they run at all. */
async function world(t: TestContext, o: { reads?: boolean; checks?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'archie-again-')), settings: FactoryOpts = { who: PAT }, factory = await fakeFactory(settings);
  factory.tokens.add('reader');
  const port = await freePort(), base = `http://127.0.0.1:${port}`, clock = { now: Date.now() };
  let server: ReturnType<typeof createPortal>, sessions = new MemorySessionStore(), due: (() => void) | undefined;
  const w = {
    factory, clock, settings, runs: new ArchieRunStore(), revisions: new ArchieRevisionStore(),
    async start() {
      due = undefined;
      w.runs = new ArchieRunStore({ dataDir: dir }); w.revisions = new ArchieRevisionStore({ dataDir: dir });
      server = createPortal({
        registry: new FileProductRegistry(dir), intake: new ArchieIntakeStore({ dataDir: dir }), drafts: new DraftStore({ dataDir: dir }), archieRuns: w.runs, archieRevisions: w.revisions, startAttempts: new StartAttempts({ dataDir: dir }),
        revisions: new MapRevisionStore({ dataDir: dir }), comments: new MapCommentStore({ dataDir: dir }), locks: new MapLockStore({ dataDir: dir }), ideaChats: new IdeaChatStore({ dataDir: dir }),
        configs: new InMemoryConfigStore(), sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => false, factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }), lostWorkDir: dir,
        runChecks: { intervalMs: o.checks === false ? 0 : 90_000, limits: runLimits(undefined), serviceToken: () => (o.reads === false ? undefined : 'reader'), clock: { now: () => clock.now, after: (_ms: number, fn: () => void) => { due = fn; return () => {}; } } },
      } as Parameters<typeof createPortal>[0]);
      await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    },
    async stop() { server.closeAllConnections(); await new Promise<void>((r) => { server.close(() => r()); }); },
    /** The portal starts again on the same folder. `signedOut`: nobody is signed in there any more. */
    async restart(signedOut = false) { await w.stop(); if (signedOut) sessions = new MemorySessionStore(); await w.start(); },
    /** One regular round, until the next one is set. */
    async round() {
      const now = due!;
      due = undefined;
      now();
      for (let i = 0; !due; i += 1) { assert.ok(i < 500, 'the round ends'); await new Promise((r) => setTimeout(r, 10)); }
    },
    wakes: () => factory.calls.filter((c) => c.method === 'POST' && c.path.endsWith('-archie/wake')),
    told: () => wokenWith((w.wakes().at(-1)!.body as { input: Record<string, unknown> }).input) as Record<string, any>,
    ends(state: string, more: Record<string, unknown> = {}) { const runId = [...factory.runs.keys()].at(-1)!; factory.runs.set(runId, { runId, state, ...more }); },
    async signIn(who: string) {
      settings.who = who;
      const cookie = await factorySignIn(base);
      settings.who = PAT;
      return async (method: string, path: string, body?: unknown) => {
        const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'cache-control': 'no-cache', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        const text = await res.text();
        return { status: res.status, text, body: (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : {}) as Record<string, any> };
      };
    },
  };
  await w.start();
  t.after(async () => { await w.stop(); factory.server.closeAllConnections(); factory.server.close(); rmSync(dir, { recursive: true, force: true }); });
  await new FileProductRegistry(dir).register({ name: 'Library', repos: ['acme/library'], techLead: SAM, pm: PAT, owner: PAT }, 5);
  await w.restart();
  const pat = await w.signIn(PAT);
  const left = async (who = pat) => (await who('GET', '/api/products/library/enablement')).body.steps.find((s: any) => s.id === 'approve-map');
  return { ...w, w, pat, left };
}
type World = Awaited<ReturnType<typeof world>>;
const PRD = '/portal-api/products/library/prd';
async function toMap(x: World): Promise<string> {
  await x.pat('POST', PRD, { prd: '# Late books\n\nMembers see their late books.' });
  x.w.ends('DONE', { result: drawn() });
  await x.w.round();
  return (await x.pat('GET', '/api/products/library/maps')).body.maps[0].id as string;
}

test('a PRD Archie did not get done is given to him again by the checks, with what was wrong, and the step says so', async (t) => {
  const x = await world(t);
  assert.ok((await x.pat('POST', PRD, { prd: '# Late books\n\nMembers see their late books.' })).status < 300);
  x.w.ends('DONE', { result: { output: { stopped: 'step_limit' } } });
  await x.w.round();
  assert.equal(x.w.wakes().length, 2, 'nobody had a page open');
  const told = x.w.told();
  assert.deepEqual([told.again, told.event.type, told.submittedBy], [{ try: 2, of: 3, wrong: 'he used all the steps he is allowed before he was done' }, 'prd-submitted', PAT]);
  assert.match(told.prd, /Members see their late books/);
  const step = await x.left();
  assert.deepEqual([step.state, /second try/.test(step.why)], ['working', true], step.why);
  await x.w.round();
  assert.equal(x.w.wakes().length, 2, 'not while he is at it');

  // An answer the validator refuses: he gets its message.
  x.w.ends('DONE', { result: drawn((m) => { delete m.epic.title; }) });
  await x.w.round();
  assert.equal(x.w.wakes().length, 3);
  assert.match(x.w.told().again.wrong, /epic map 1 is not valid: .*title/);
  assert.match((await x.left()).why, /third and last try/);

  x.w.ends('FAILED', { error: 'It broke.' });
  await x.w.round();
  await x.w.round();
  assert.equal(x.w.wakes().length, 3, 'no fourth');
  const steps = (await x.pat('GET', '/api/products/library/enablement')).body.steps;
  assert.match(steps.find((s: any) => s.id === 'send-prd').title, /ended FAILED\. It broke\. He tried 3 times\./);

  // The person sends it again: that is a first try, and the next one is the portal's again.
  await x.pat('POST', PRD, { prd: '# Late books\n\nMembers see their late books.' });
  assert.equal(x.w.told().again, undefined);
  x.w.ends('TIMED_OUT');
  await x.w.round();
  assert.equal(x.w.told().again.try, 2);
  x.w.ends('DONE', { result: drawn() });
  await x.w.round();
  assert.match((await x.left()).title, /^Approve the intent map/);
});

test('the count and a start that is due are kept over a restart; nobody signed in, he starts once the team looks again', async (t) => {
  const x = await world(t);
  await x.pat('POST', PRD, { prd: '# Late books' });
  x.w.ends('DONE', { result: NO_STEPS });
  await x.w.restart(true);
  for (let i = 0; i < 3; i += 1) { x.w.clock.now += 60 * 60_000; await x.w.round(); }
  assert.deepEqual([x.w.wakes().length, x.w.runs.latestForProduct('library')!.again?.try], [1, 2], 'nobody\'s rights to start him with, and no count is used up');
  // Another one of the team looks. The look starts nothing by itself; the next round does, for the person who sent the PRD.
  const sam = await x.w.signIn(SAM);
  const step = await x.left(sam);
  assert.deepEqual([step.state, /second try/.test(step.why), x.w.wakes().length], ['working', true, 1]);
  await x.w.round();
  assert.deepEqual([x.w.wakes().length, x.w.told().again.try, x.w.told().submittedBy], [2, 2, PAT]);
  x.w.ends('DONE', { result: NO_STEPS });
  await x.w.restart();
  await x.left(sam);
  await x.w.round();
  x.w.ends('DONE', { result: NO_STEPS });
  await x.w.restart();
  await x.left(sam);
  await x.w.round();
  await x.w.round();
  assert.deepEqual([x.w.wakes().length, x.w.runs.latestForProduct('library')!.state], [3, 'failed']);
});

test('a start the factory does not confirm is not sent twice, and one it could not take is sent in the next round', async (t) => {
  const x = await world(t);
  await x.pat('POST', PRD, { prd: '# Late books' });
  x.w.ends('DONE', { result: NO_STEPS });
  x.w.settings.wakeStatus = 503;
  await x.w.round();
  assert.match((await x.left()).why, /second try/);
  x.w.settings.wakeStatus = undefined;
  x.factory.agents.down = true;
  await x.w.round();
  const key = x.factory.agents.key!;
  assert.match(key, /^again-/);
  x.factory.agents.down = false;
  const wakes = x.w.wakes().length;
  await x.w.round();
  await x.w.restart();
  await x.w.round();
  assert.equal(x.w.wakes().length, wakes, 'it may be running');
  x.factory.runs.set('run-late', { runId: 'run-late', state: 'DONE', result: drawn() });
  x.factory.agents.list = [{ runId: 'run-late', idempotencyKey: key, state: 'DONE' }];
  await x.w.round();
  assert.match((await x.left()).title, /^Approve the intent map/);
});

test('a start the factory keeps refusing for the moment is given up after an hour, and then a person can send again', async (t) => {
  for (const status of [401, 429, 503]) {
    const x = await world(t);
    const map = await toMap(x), MAP = `/api/products/library/maps/${map}`;
    await x.pat('POST', `${MAP}/talk`, { action: 'say', message: 'Members only.' });
    x.w.ends('DONE', { result: NO_STEPS });
    x.w.settings.wakeStatus = status;
    await x.w.round();
    x.w.clock.now += 50 * 60_000;
    await x.w.restart();
    await x.w.round();
    assert.equal((await x.pat('GET', `${MAP}/talk`)).body.step, 'archie', `${status}: still asked for`);
    x.w.clock.now += 11 * 60_000;
    await x.w.round();
    const talk = (await x.pat('GET', `${MAP}/talk`)).body;
    assert.deepEqual([talk.step, talk.actions], ['failed', ['say', 'retry']], String(status));
    assert.match(talk.note, /For an hour he could not be started again\./);
    x.w.settings.wakeStatus = undefined;
    assert.ok((await x.pat('POST', `${MAP}/talk`, { action: 'retry' })).status < 300);
    assert.equal((await x.pat('GET', `${MAP}/talk`)).body.step, 'archie');
  }
});

test('a later try waits while Archie is at something else about the same map', async (t) => {
  const x = await world(t);
  const map = await toMap(x), MAP = `/api/products/library/maps/${map}`;
  await x.pat('POST', `${MAP}/talk`, { action: 'say', message: 'Members only.' });
  x.w.ends('DONE', { result: NO_STEPS });
  x.w.settings.wakeStatus = 503;
  await x.w.round();
  x.w.settings.wakeStatus = undefined;
  const waiting = x.w.revisions.talk('library', map).at(-1)!, wakes = x.w.wakes().length;
  const { again: _a, ...plain } = waiting;
  for (const state of ['running', 'unknown'] as const) {
    x.factory.runs.set('run-other', { runId: 'run-other', state: 'WORKING' });
    x.w.revisions.put({ ...plain, id: 'other', state, runId: state === 'running' ? 'run-other' : '', watch: { since: new Date(x.w.clock.now).toISOString() } as never });
    await x.w.round();
    assert.equal(x.w.wakes().length, wakes, state);
  }
  x.w.revisions.put({ ...plain, id: 'other', state: 'failed', runId: '' });
  await x.w.round();
  assert.deepEqual([x.w.wakes().length, x.w.told().again.try], [wakes + 1, 2]);
});

test('a talk and sent comments are tried again too, without a service credential while the person is signed in', async (t) => {
  const x = await world(t, { reads: false });
  const map = await toMap(x), MAP = `/api/products/library/maps/${map}`;
  await x.pat('POST', `${MAP}/talk`, { action: 'say', message: 'Members only.' });
  x.w.ends('DONE', { result: NO_STEPS });
  await x.w.round();
  let told = x.w.told();
  assert.deepEqual([told.event.type, told.again.try, told.chat.map((m: any) => m.text)], ['map-chat', 2, ['Members only.']]);
  let talk = (await x.pat('GET', `${MAP}/talk`)).body;
  assert.deepEqual([talk.step, talk.messages.length, /second try/.test(talk.note)], ['archie', 1, true]);
  assert.equal((await x.pat('POST', `${MAP}/talk`, { action: 'say', message: 'Hello?' })).status, 409, 'never two at once');
  assert.match((await x.left()).why, /second try/);
  x.w.ends('FAILED');
  await x.w.round();
  x.w.ends('FAILED');
  await x.w.round();
  talk = (await x.pat('GET', `${MAP}/talk`)).body;
  assert.deepEqual([talk.step, talk.actions, x.w.wakes().length], ['failed', ['say', 'retry'], 4]);
  assert.match(talk.note, /He tried 3 times\..*Press "Try again"/);
  // Pressed, it is a new first try: the next one is a start of its own.
  await x.pat('POST', `${MAP}/talk`, { action: 'retry' });
  x.w.ends('FAILED');
  await x.w.round();
  assert.deepEqual([x.w.wakes().length, x.w.told().again.try], [6, 2]);
  x.w.ends('DONE', { result: reply({ answer: 'Members only now.', intentMap: { initiative: null, epics: [epic((m) => { m.version = 2; m.demos[0].observable = 'Members only.'; })] } }) });
  await x.w.round();
  talk = (await x.pat('GET', `${MAP}/talk`)).body;
  assert.deepEqual([talk.step, talk.revision], ['ready', 2]);

  const sent = await x.pat('POST', `${MAP}/comments`, { target: { kind: 'epic', id: 'epic' }, text: 'Say who pays.' });
  const ok = sent.status === 201 ? sent : await x.pat('POST', `${MAP}/comments`, { target: { kind: 'demo', id: epic().demos[0].id }, text: 'Say who pays.' });
  assert.equal(ok.status, 201, ok.text);
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 202);
  x.w.ends('DONE', { result: reply({ nothing: true }) });
  await x.w.round();
  told = x.w.told();
  assert.deepEqual([told.event.type, told.again.try, told.comments.map((c: any) => c.text)], ['map-comments-sent', 2, ['Say who pays.']]);
  assert.match((await x.pat('GET', `/ui/products/library/maps/${map}`)).text, /second try/);
  x.w.ends('DONE', { result: drawn((m) => { m.version = 3; m.demos[0].observable = 'The library pays.'; }) });
  await x.w.round();
  assert.equal((await x.pat('GET', `${MAP}/revisions`)).body.current, 3);
});

test('what a person ended, what another PRD replaced, and a portal without checks are left to people', async (t) => {
  const x = await world(t);
  await x.pat('POST', PRD, { prd: '# One' });
  x.w.ends('CANCELLED');
  await x.w.round();
  assert.deepEqual([x.w.wakes().length, x.w.runs.latestForProduct('library')!.state], [1, 'failed']);
  await x.pat('POST', PRD, { prd: '# Two' });
  const two = [...x.factory.runs.keys()].at(-1)!;
  await x.pat('POST', PRD, { prd: '# Three' });
  x.factory.runs.set(two, { runId: two, state: 'FAILED' });
  await x.w.round();
  assert.equal(x.w.wakes().length, 3);
  assert.deepEqual(x.w.runs.listForProduct('library').map((r) => r.state), ['failed', 'failed', 'running']);

  const y = await world(t, { checks: false });
  await y.pat('POST', PRD, { prd: '# One' });
  y.w.ends('DONE', { result: NO_STEPS });
  const steps = (await y.pat('GET', '/api/products/library/enablement')).body.steps;
  assert.match(steps.find((s: any) => s.id === 'send-prd').title, /all the steps he is allowed/);
  assert.equal(y.w.wakes().length, 1);
});
