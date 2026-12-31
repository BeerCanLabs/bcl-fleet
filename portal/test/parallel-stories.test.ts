// Flo runs stories side by side (process/workflow.md, step 7; skills/stories). Flo is played by plain code that follows
// the skill's rules: it asks the portal over HTTP which stories may start and wakes Cody once for each, on a stand-in
// factory. No model is called.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { DEFAULTS, resolveConfig, validateConfig } from '../src/config/schema.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { KeptFileError } from '../src/kept-file.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FileStoryBoard, StoryBoard } from '../src/stories/board.ts';
import { planStories } from '../src/stories/plan.ts';
import { keptStory, storyKey } from '../src/stories/routes.ts';
import { StandInFactory } from './helpers/stand-in-factory.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';

const FLO = 'flow-test-credential-0123456789abcdef';
const CODY = 'acme-cody';
const PHASE = 7;
/** Two independent stories, and one that needs the first. */
const SAMPLE = [{ story: 11 }, { story: 12 }, { story: 13, depends_on: [11] }];

interface Next { start: string[]; running: string[]; waiting: Array<{ story: string; reason: string }>; limit: number }

async function portal(opts: { stories?: StoryBoard; repos?: string[] } = {}) {
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const server = createPortal({
    registry, configs, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    agentCredentials: new AgentCredentials(`flow=${FLO}\ncody=cody-test-credential-0123456789abcdef`),
    ...(opts.stories ? { stories: opts.stories } : {}),
  });
  const repos = opts.repos ?? ['acme/shop'];
  await registry.register({ name: 'Shop', repos, techLead: 'tl.lee', pm: 'pat.po' }, repos.length);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${FLO}` }) => {
    const res = await fetch(`${base}/api/products/shop/stories${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  return { base, configs, ask, close: () => server.close() };
}

type Portal = Awaited<ReturnType<typeof portal>>;

/** Flo's part of the skill's rules: ask, wake Cody once for each story to start, give the place back on a refusal. */
async function flo(p: Portal, factory: StandInFactory, stories: unknown[] = SAMPLE): Promise<Next> {
  const { status, body } = await p.ask('POST', '/next', { phase: PHASE, stories });
  assert.equal(status, 200, JSON.stringify(body));
  const next = body as unknown as Next;
  for (const story of next.start) {
    const woken = await fetch(`${factory.url}/api/v1/agents/${CODY}/wake`, { method: 'POST', body: JSON.stringify({ input: { story } }) });
    if (woken.status !== 202) assert.equal((await p.ask('POST', '/finish', { story, outcome: 'released' })).status, 200);
  }
  return next;
}

const working = (factory: StandInFactory) => factory.working(CODY).map((r) => r.input.story);
const reasons = (next: Next) => Object.fromEntries(next.waiting.map((w) => [w.story, w.reason]));

test('two independent stories start together, and the dependent one starts when the story it needs is done', async () => {
  const factory = await new StandInFactory({ runsPerAgent: 2 }).start();
  const p = await portal();
  try {
    const first = await flo(p, factory);
    assert.deepEqual(first.start, ['11', '12']);
    assert.deepEqual(working(factory), ['11', '12'], 'two runs of Cody work at the same time');
    assert.deepEqual(reasons(first), { 13: 'waits for #11, not known to be done' });

    // Finishing the other story frees a place, but not for a story whose dependency is still in progress.
    factory.end('run-2');
    await p.ask('POST', '/finish', { story: 12, outcome: 'done' });
    assert.deepEqual((await flo(p, factory)).start, []);
    assert.deepEqual(working(factory), ['11']);

    factory.end('run-1');
    await p.ask('POST', '/finish', { story: 11, outcome: 'done' });
    assert.deepEqual((await flo(p, factory)).start, ['13']);
    assert.deepEqual(working(factory), ['13']);
  } finally { p.close(); factory.stop(); }
});

test('no more stories start than the limit, which is a setting that starts at two', async () => {
  assert.equal(DEFAULTS.stories.max_parallel, 2);
  const factory = await new StandInFactory({ runsPerAgent: 10 }).start();
  const p = await portal();
  const four = [21, 22, 23, 24].map((story) => ({ story }));
  try {
    const first = await flo(p, factory, four);
    assert.equal(first.limit, 2);
    assert.deepEqual(first.start, ['21', '22']);
    assert.deepEqual(reasons(first), {
      23: '2 stories are in progress, and the limit (stories.max_parallel) is 2',
      24: '2 stories are in progress, and the limit (stories.max_parallel) is 2',
    });
    await p.configs.put('shop', { stories: { max_parallel: 3 } }, 'pat.po');
    assert.deepEqual((await flo(p, factory, four)).start, ['23']);
    // A lower limit stops nothing that is in progress.
    await p.configs.put('shop', { stories: { max_parallel: 1 } }, 'pat.po');
    const lowered = await flo(p, factory, four);
    assert.deepEqual([lowered.start, lowered.running], [[], ['21', '22', '23']]);
  } finally { p.close(); factory.stop(); }
  for (const bad of [0, 21, 1.5, '2', null]) {
    assert.deepEqual(validateConfig(resolveConfig({ stories: { max_parallel: bad as number } })), ['stories.max_parallel must be an integer 1-20'], String(bad));
  }
  for (const bad of [4, 1_441, null]) {
    assert.deepEqual(validateConfig(resolveConfig({ stories: { check_after_minutes: bad as number } })), ['stories.check_after_minutes must be an integer 5-1440'], String(bad));
  }
});

test('on a factory that runs one Cody at a time, the stories run one after the other', async () => {
  // The factory of today queues the second run.
  const queues = await new StandInFactory({ runsPerAgent: 1 }).start();
  const p = await portal();
  try {
    await flo(p, queues);
    assert.deepEqual(working(queues), ['11']);
    queues.end('run-1');
    assert.deepEqual(working(queues), ['12']);
  } finally { p.close(); queues.stop(); }
  // A factory that refuses a second run: the story gives its place back and starts later.
  const refuses = await new StandInFactory({ runsPerAgent: 1, refuseBusy: true }).start();
  const q = await portal();
  try {
    await flo(q, refuses);
    assert.deepEqual(working(refuses), ['11']);
    refuses.end('run-1');
    await q.ask('POST', '/finish', { story: 11, outcome: 'done' });
    // Both may start now; the factory again takes one of them.
    assert.deepEqual((await flo(q, refuses)).start, ['12', '13']);
    assert.deepEqual(working(refuses), ['12']);
  } finally { q.close(); refuses.stop(); }
});

test('two wakes of Flo at once do not start more stories than the limit, nor one story twice', async () => {
  const p = await portal();
  try {
    const answers = await Promise.all(Array.from({ length: 6 }, () => p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 1 }, { story: 2 }, { story: 3 }] })));
    assert.deepEqual(answers.flatMap((a) => (a.body as unknown as Next).start).sort(), ['1', '2']);
  } finally { p.close(); }
});

test('a story Flo lists as done counts as done, also when the portal never heard that it finished', async () => {
  const p = await portal();
  try {
    await p.ask('POST', '/next', { phase: PHASE, stories: SAMPLE });
    const { body } = await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11, done: true }, SAMPLE[1], SAMPLE[2]] });
    assert.deepEqual([body.start, body.running], [['13'], ['12']]);
    // A finished story is not started again unless its place was given back.
    assert.deepEqual((await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }] })).body.start, []);
    await p.ask('POST', '/finish', { story: 11, outcome: 'released' });
    await p.ask('POST', '/finish', { story: 12, outcome: 'done' });
    assert.deepEqual((await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }] })).body.start, ['11']);
  } finally { p.close(); }
});

test('the stories in progress survive a restart, and an unreadable file stops the start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stories-'));
  try {
    const before = new FileStoryBoard(dir);
    await before.next('shop', { phase: PHASE, stories: [{ story: '11', dependsOn: [] }, { story: '12', dependsOn: [] }], finished: ['10'], limit: 2, checkAfterMinutes: 60 });
    const after = new FileStoryBoard(dir);
    assert.deepEqual(after.list('shop'), before.list('shop'));
    assert.deepEqual((await after.next('shop', { phase: PHASE, stories: [{ story: '14', dependsOn: ['10'] }], finished: [], limit: 2, checkAfterMinutes: 60 })).start, []);
    // A write that fails changes nothing.
    const file = join(dir, 'stories.json');
    const saved = readFileSync(file, 'utf8');
    rmSync(dir, { recursive: true });
    await assert.rejects(after.finish('shop', '11', 'done'));
    assert.equal(after.list('shop').find((s) => s.story === '11')?.state, 'running');
    assert.match(saved, /"story": "11"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const bad = mkdtempSync(join(tmpdir(), 'stories-bad-'));
  try {
    for (const text of ['{', '[]', '{"products":{"shop":[{"story":"1"}]}}']) {
      writeFileSync(join(bad, 'stories.json'), text);
      assert.throws(() => new FileStoryBoard(bad), KeptFileError);
      assert.equal(readFileSync(join(bad, 'stories.json'), 'utf8'), text);
    }
  } finally { rmSync(bad, { recursive: true, force: true }); }
});

test('a story in progress is given to one caller to check once the time has passed, and never before', async () => {
  let now = Date.parse('2026-01-01T00:00:00Z');
  const p = await portal({ stories: new StoryBoard({ now: () => new Date(now).toISOString() }) });
  const next = async () => (await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }] })).body as unknown as Next & { check: string[] };
  try {
    assert.deepEqual((await next()).start, ['11']);
    // Another run of Flo asks at once: the story is in progress, and there is nothing to do for it.
    const other = await next();
    assert.deepEqual([other.start, other.running, other.check], [[], ['11'], []]);
    now += 60 * 60_000;
    assert.deepEqual((await Promise.all([next(), next(), next()])).map((n) => n.check), [['11'], [], []]);
    now += 60 * 60_000;
    assert.deepEqual((await next()).check, ['11']);
    // The product team can free a place that nobody uses.
    const cookie = await sessionCookieFor(p.base, 'tl.lee');
    assert.equal((await p.ask('POST', '/release', { story: 11 }, { cookie })).status, 200);
    assert.deepEqual((await next()).start, ['11']);
  } finally { p.close(); }
});

test('a run of Cody that ends early has its story checked at once, and only once', async () => {
  const p = await portal();
  const next = async (ended?: unknown) => (await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }, { story: 12 }], ...(ended ? { ended } : {}) })).body as { check: string[]; error?: string };
  try {
    await next();
    assert.deepEqual((await next()).check, []);
    // The event may arrive several times.
    const same = await Promise.all([1, 2, 3].map(() => next({ story: '#11', run: 'run-1' })));
    assert.deepEqual(same.map((n) => n.check), [['11'], [], []]);
    assert.deepEqual((await next({ story: 11, run: 'run-2' })).check, ['11'], 'the run that took its place may be lost too');
    assert.deepEqual((await next({ story: 99, run: 'run-3' })).check, []);
    await p.ask('POST', '/finish', { story: 12, outcome: 'done' });
    assert.deepEqual((await next({ story: 12, run: 'run-4' })).check, [], 'a story that is done needs no check');
    for (const bad of [{ story: 11 }, { run: 'run-5' }, { story: 11, run: '' }, 'run-5']) assert.equal((await next(bad)).error, 'stories_invalid');
  } finally { p.close(); }
});

test('a story whose run is lost is tried once more, then left for a person', async () => {
  const p = await portal();
  const lost = async () => (await p.ask('POST', '/finish', { story: 11, outcome: 'lost' }));
  try {
    assert.equal((await lost()).status, 404, 'it was never started');
    await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }] });
    assert.equal((await lost()).body.retry, true);
    assert.deepEqual(((await p.ask('GET', '')).body.stories as Array<{ state: string }>).map((s: { state: string }) => s.state), ['running'], 'it keeps its place for the second try');
    assert.deepEqual((await lost()).body, { productId: 'shop', story: '11', outcome: 'released', retry: false });
    assert.deepEqual(((await p.ask('GET', '')).body.stories as Array<{ state: string }>).map((s) => s.state), ['released']);
    // Once a person has looked and the story is Ready again, it starts afresh.
    assert.deepEqual((await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 11 }] })).body.start, ['11']);
    assert.equal((await lost()).body.retry, true);
  } finally { p.close(); }
});

test('a needed story of an earlier phase counts once it is listed as done; releasing twice is fine', async () => {
  const p = await portal();
  try {
    const waits = (await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 31, depends_on: [5] }] })).body as unknown as Next;
    assert.deepEqual(waits.waiting, [{ story: '31', reason: 'waits for #5, not known to be done' }]);
    assert.deepEqual((await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 31, depends_on: [5] }, { story: 5, done: true }] })).body.start, ['31']);
    for (let i = 0; i < 2; i++) assert.equal((await p.ask('POST', '/finish', { story: 31, outcome: 'released' })).status, 200);
  } finally { p.close(); }
});

test('a needed story that is neither Ready nor done is named only in depends_on, and does not start', async () => {
  const p = await portal();
  try {
    const next = (await p.ask('POST', '/next', { phase: PHASE, stories: [{ story: 13, depends_on: [11] }] })).body as unknown as Next;
    assert.deepEqual([next.start, reasons(next)], [[], { 13: 'waits for #11, not known to be done' }]);
  } finally { p.close(); }
});

test('only Flo starts stories; the product team may look and give a place back', async () => {
  const p = await portal();
  try {
    const cookie = await sessionCookieFor(p.base, 'pat.po');
    const outsider = await sessionCookieFor(p.base, 'out.sider');
    await p.ask('POST', '/next', { phase: PHASE, stories: SAMPLE });
    for (const headers of [{}, { cookie }, { authorization: 'Bearer cody-test-credential-0123456789abcdef' }] as Array<Record<string, string>>) {
      for (const path of ['/next', '/finish']) assert.ok([401, 403, 404].includes((await p.ask('POST', path, { phase: PHASE, stories: [] }, headers)).status), path);
    }
    for (const headers of [{}, { cookie: outsider }, { authorization: `Bearer ${FLO}` }] as Array<Record<string, string>>) assert.ok([401, 403, 404].includes((await p.ask('POST', '/release', { story: 11 }, headers)).status));
    await p.ask('POST', '/finish', { story: 12, outcome: 'done' });
    assert.equal((await p.ask('POST', '/release', { story: 12 }, { cookie })).status, 409, 'a story that is done stays done');
    const seen = await p.ask('GET', '', undefined, { cookie });
    assert.equal(seen.status, 200);
    assert.deepEqual((seen.body.stories as Array<{ story: string }>).map((s) => s.story), ['11', '12']);
    assert.equal((await p.ask('GET', '', undefined, { cookie: outsider })).status, 404);
  } finally { p.close(); }
});

test('a request that names no story of the product, or makes no sense, starts nothing', async () => {
  const p = await portal();
  try {
    for (const [body, said] of [
      [{ stories: SAMPLE }, /phase must be/],
      [{ phase: PHASE }, /stories must be a list/],
      [{ phase: PHASE, stories: [{ story: 1 }, { story: '#1' }] }, /#1 is listed twice/],
      [{ phase: PHASE, stories: [{ story: 1, depends_on: ['acme/shop#1'] }] }, /cannot depend on itself/],
      [{ phase: PHASE, stories: [{ story: 4, depends_on: [1] }, { story: 1, depends_on: [9, 2] }, { story: 2, depends_on: [3] }, { story: 3, depends_on: [1] }] }, /wait for each other, so none could start: #1, #2, #3$/],
      [{ phase: PHASE, stories: [{ story: 'other/repo#1' }] }, /number of a story issue in this product/],
      [{ phase: PHASE, stories: [{ story: 1, depends_on: ['x'] }] }, /depends_on names something/],
      [{ phase: PHASE, stories: [{ story: 1, done: 'yes' }] }, /done must be true or false/],
    ] as const) {
      const { status, body: answer } = await p.ask('POST', '/next', body);
      assert.deepEqual([status, answer.error], [400, 'stories_invalid']);
      assert.match((answer.errors as string[]).join(), said);
    }
    assert.equal((await p.ask('POST', '/finish', { story: 5, outcome: 'done' })).status, 404);
    assert.equal((await p.ask('POST', '/finish', { story: 5, outcome: 'merged' })).status, 400);
    assert.deepEqual((await p.ask('GET', '')).body.stories, []);
  } finally { p.close(); }
});

test('one story has one name; with several repos the repo is part of it', () => {
  for (const raw of [12, '12', '#12', 'acme/shop#12', 'Acme/Shop#12']) assert.equal(storyKey(raw, ['acme/shop']), '12', String(raw));
  assert.equal(storyKey('acme/api#12', ['acme/shop', 'acme/api']), 'acme/api#12');
  for (const raw of [12, 'acme/web#12', 0, -1, 1.5, '012', null, {}]) assert.equal(storyKey(raw, ['acme/shop', 'acme/api']), null, String(raw));
});

test('a story of the main repo keeps its name when the product gets another repo', () => {
  for (const repos of [['acme/shop'], ['acme/shop', 'acme/api']]) for (const raw of [12, '#12', 'Acme/Shop#12']) assert.equal(keptStory(raw, repos), '12', String(raw));
  assert.equal(keptStory('acme/api#12', ['acme/shop', 'acme/api']), 'acme/api#12');
  for (const raw of ['acme/web#12', 0, null]) assert.equal(keptStory(raw, ['acme/shop', 'acme/api']), null, String(raw));
});

test('a story that was kept as owner/name#12 is still found, and goes on under that name', async () => {
  const repos = ['acme/shop', 'acme/api'];
  assert.equal(keptStory(12, repos, ['acme/shop#12']), 'acme/shop#12');
  assert.equal(keptStory('#12', repos, ['12', 'acme/shop#12']), '12');
  const stories = new StoryBoard();
  await stories.next('shop', { phase: PHASE, stories: [{ story: 'acme/shop#5', dependsOn: [] }], finished: [], limit: 2, checkAfterMinutes: 60 });
  const p = await portal({ stories, repos });
  try {
    const { status, body } = await p.ask('POST', '/finish', { story: 5, outcome: 'done' });
    assert.equal(status, 200, JSON.stringify(body));
  } finally { p.close(); }
});

test('the plan keeps the order it was given and names every open dependency', () => {
  const plan = planStories({
    stories: [{ story: '3', dependsOn: ['1', '2'] }, { story: '5', dependsOn: [] }, { story: '4', dependsOn: [] }],
    done: new Set(), running: new Set(), limit: 1,
  });
  assert.deepEqual(plan, { start: ['5'], waiting: [
    { story: '3', reason: 'waits for #1, #2, not known to be done' },
    { story: '4', reason: '1 story is in progress, and the limit (stories.max_parallel) is 1' },
  ] });
});
