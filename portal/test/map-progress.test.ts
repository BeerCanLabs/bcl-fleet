// What an approved intent map says about each demo, who may sign one off, and what that lets start (docs/map-progress.md).
// The real portal runs here with people of a team, somebody outside it, and Flo and Tessa as agents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { withProgress } from '../src/maps/page.ts';
import type { DemoProgress, MapProgress } from '../src/maps/progress.ts';
import { MapProgressStore } from '../src/maps/progress-store.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import type { FlowRunner } from '../src/setup/flow-run.ts';
import { createPortal, unconfiguredInspector, type PortalDeps } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { inlineScripts } from '../src/security-headers.ts';
import { FileStoryBoard } from '../src/stories/board.ts';
import { RunCostStore } from '../src/stories/run-costs.ts';
import { sessionCookieFor } from './helpers/signed-in.ts';
import { writeDeployment, writeInfra, type DeploymentRecord, type InfraRecord } from '../../thanos/src/record.ts';
import { saveProductEnvironment } from '../src/setup/thanos-env.ts';

const COMMIT = 'c'.repeat(40);
const MAP = 'epic-104';
type Body = Record<string, any>;

/** d1 only a harness runs; d2 needs d1 and a person; d3 is on its own. */
function map() {
  const m = JSON.parse(readFileSync(new URL('../../skills/intent-map/examples/webhook-delivery.json', import.meta.url), 'utf8'));
  const [d1, d2, d3] = m.demos;
  const act = (id: string, interactive: boolean, summary: string) => ({
    id, summary, driver: interactive ? 'human-driven' : 'harness-driven', execution: interactive ? 'INTERACTIVE' : 'DETERMINISTIC', surfaces: [interactive ? 'ui' : 'api'], intervention: interactive ? 'person' : 'none',
  });
  d1.actions = [act('send', false, 'POST an event to the API and compare the stored row')];
  d2.actions = [act('watch', true, 'Open the delivery log and find the retried event')];
  d3.actions = [act('replay', false, 'POST a replay to the API and compare the stored row')];
  // Two demos say it in the skill's words of today, one in the earlier words. Both count the same.
  Object.assign(d1.actions[0], { execution: 'SYSTEM', user_facing: false });
  Object.assign(d2.actions[0], { execution: 'USER_FACING', user_facing: true });
  m.demos = [d1, d2, d3];
  [d1.phase, d2.phase, d3.phase] = [1, 2, 1];
  [d2.demo, d3.demo] = [3, 2];
  m.phases = m.phases.slice(0, 2);
  m.edges = [{ from: 'd1', to: 'd2', label: 'delivers', intent: 'Retries need a delivery that works first' }];
  return m;
}

let now = Date.parse('2026-12-28T10:00:00Z');
const clock = () => new Date((now += 1000)).toISOString();

async function portal(dir = mkdtempSync(join(tmpdir(), 'map-progress-')), flowRunner?: FlowRunner, runCosts = new RunCostStore(), more: Partial<PortalDeps> = {}) {
  const drafts = new DraftStore();
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Shop', repos: ['acme/shop'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'dev.kim', role: 'developer' }] });
  drafts.publishFromArchie({ productId: 'shop', sessionId: 's', actor: 'archie', prdTitle: 'PRD', runId: 'r', initiative: null, epics: [{ epicNumber: 104, json: map() }] });
  const secret = (n: string) => `${n}-test-credential-0123456789abcdef`;
  const server = createPortal({
    registry, drafts, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'tester', runCosts, ...(flowRunner ? { flowRunner } : {}),
    stories: new FileStoryBoard(dir, { now: clock }), locks: new MapLockStore({ dataDir: dir }), revisions: new MapRevisionStore({ dataDir: dir }),
    mapProgress: new MapProgressStore({ dataDir: dir, now: clock }),
    agentCredentials: new AgentCredentials(['flow', 'tessa', 'rev'].map((a) => `${a}=${secret(a)}`).join('\n')), ...more,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookies = new Map<string, string>();
  const as = async (who: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Body; text: string }> => {
    const agent = who.startsWith('agent:') ? who.slice(6) : null;
    if (!agent && !cookies.has(who)) cookies.set(who, await sessionCookieFor(base, who));
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', ...(agent ? { authorization: `Bearer ${secret(agent)}` } : { cookie: cookies.get(who)! }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: Body = {};
    try { parsed = JSON.parse(text) as Body; } catch { /* a page */ }
    return { status: res.status, body: parsed, text };
  };
  const flow = (path: string, body: unknown) => as('agent:flow', 'POST', `/api/products/shop/stories/${path}`, body);
  const p = {
    /** The team approves a changed map of the same epic, as epic-<n>. */
    change: async (n: number, edit: (m: Body) => void) => {
      const changed = map();
      edit(changed);
      const before = drafts.current('shop')!.maps.map((m) => ({ epicNumber: m.epicNumber, json: m.json as unknown as Record<string, unknown> }));
      drafts.publishFromArchie({ productId: 'shop', sessionId: 's', actor: 'archie', prdTitle: 'PRD', runId: `r${n}`, initiative: null, epics: [{ epicNumber: n, json: changed }], approved: before });
      assert.equal((await as('pat.po', 'POST', `/api/products/shop/maps/epic-${n}/approve`, {})).status, 201);
    },
    base, dir, as, flow, close: () => server.close(),
    demos: (who: string, action: string, body: unknown) => as(who, 'POST', `/api/demos/shop/${MAP}/${action}`, body),
    see: async (demo: string, who = 'pat.po'): Promise<DemoProgress> => ((await as(who, 'GET', `/api/demos/shop/${MAP}`)).body as unknown as MapProgress).demos.find((d) => d.demo === demo)!,
    next: async (stories: object[]) => { const r = await flow('next', { phase: 7, stories }); assert.equal(r.status, 200, r.text); return r.body; },
    done: (story: number) => flow('finish', { story, outcome: 'done' }),
    check: (demo: string, passed = true) => flow('demo-check', { map: MAP, demo, passed, commit: COMMIT, evidence: 'https://ci.example.test/1' }),
  };
  if (!(await as('pat.po', 'GET', '/api/products/shop/maps/epic-104/approve')).body.lock) await as('pat.po', 'POST', `/api/products/shop/maps/${MAP}/approve`, {});
  return p;
}
const at = (demo: string) => ({ map: MAP, demo });

test('Flo names the stories of a demo before anything starts, and the page lists them; nothing starts and no phase is needed', async () => {
  const p = await portal();
  try {
    const told = await p.flow('next', { stories: [{ story: 12, ...at('d2'), ready: false }] });
    assert.deepEqual([told.status, told.body], [200, { productId: 'shop' }]);
    await p.next([{ story: 11, ...at('d1') }]);
    await p.done(11);
    await p.check('d1');
    const d2 = await p.see('d2');
    assert.deepEqual([d2.state, d2.stories, d2.to_check], ['not_started', [{ story: '12', state: 'not_started' }], undefined]);
    assert.equal((await p.flow('next', { stories: [{ story: 12, ...at('d2') }] })).status, 400, 'a start needs its phase');
  } finally { p.close(); }
});

test('a demo that is ready to try has the address of the running product, and only a plain https one', async () => {
  const p = await portal();
  try {
    await p.next([{ story: 11, ...at('d1') }]);
    await p.done(11);
    await p.check('d1');
    await p.next([{ story: 12, ...at('d2') }]);
    await p.done(12);
    for (const [address, shown] of [['https://shop.example.test/a?b="><i>', 'https://shop.example.test/a?b=%22%3E%3Ci%3E'], ['http://shop.example.test/', undefined], ['javascript:alert(1)', undefined], ['https://pat:x@shop.example.test/', undefined], [7, undefined], [undefined, undefined]] as const) {
      assert.equal((await p.flow('demo-check', { map: MAP, demo: 'd2', passed: true, commit: COMMIT, evidence: 'x', address })).status, 200);
      assert.equal((await p.see('d2')).try_it!.address, shown);
    }
    assert.match((await p.as('pat.po', 'GET', `/ui/demos/shop/${MAP}`)).text, /Try it here: /);
  } finally { p.close(); }
});

test('the demos page says where to open the running product, when a deployment with an address is recorded', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'map-progress-state-'));
  await saveProductEnvironment(stateDir, 'shop', { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', allowedFrom: ['203.0.113.7'] });
  const p = await portal(undefined, undefined, undefined, { fleetStateDir: stateDir });
  const deployed = (url: string | null) => writeDeployment(stateDir, { product: 'shop', environment: 'test', cloud: 'aws', url, sha: COMMIT, deployedBy: 'thanos', via: 'codebuild', status: url === null ? 'failed' : 'deployed', deployedAt: clock() } as DeploymentRecord);
  const page = async () => (await p.as('pat.po', 'GET', `/ui/demos/shop/${MAP}`)).text;
  const said = async () => (await p.as('pat.po', 'GET', `/api/demos/shop/${MAP}`)).body.product as Body;
  try {
    const silent = async (why: string) => {
      assert.doesNotMatch(await page(), /id="running"|>Open Shop</, why);
      assert.equal('url' in await said(), false, why);
    };
    await silent('nothing is deployed');
    for (const url of [null, 'javascript:alert(1)', 'file:///etc/passwd', 'http://someone@shop.example.test/', 'not an address']) { await deployed(url); await silent(String(url)); }
    await deployed('http://shop.example.test:8080/a?b="><i>');
    const url = 'http://shop.example.test:8080/a?b=%22%3E%3Ci%3E';
    assert.equal((await said()).url, url);
    const shown = await page();
    assert.ok(shown.includes(`<a id="running" href="${url}" target="_blank" rel="noopener noreferrer">Open Shop</a>`), shown);
    assert.ok(shown.indexOf('id="running"') < shown.indexOf('id="demos"'), 'at the top');
    await deployed('https://shop.example.test/?x=1&y=2');
    assert.match(await page(), /href="https:\/\/shop\.example\.test\/\?x=1&amp;y=2"/);
    await writeInfra(stateDir, { product: 'shop', environment: 'test', cloud: 'aws', stack: 's', resources: [], appliedAt: '', status: 'failed', nothingMade: true } as unknown as InfraRecord);
    await silent('nothing was ever made there');
    assert.equal((await p.as('out.sider', 'GET', `/api/demos/shop/${MAP}`)).status, 404, 'no more people see it than saw the demos');
  } finally { p.close(); }
});

test('a demo goes from not started to green as its story runs, waits, is done and its checks pass; a reopened story takes it back', async () => {
  const p = await portal();
  try {
    assert.equal((await p.see('d1')).state, 'not_started');
    const next = await p.next([{ story: 11, ...at('d1') }, { story: 12, ...at('d2') }]);
    assert.deepEqual(next.start, ['11']);
    assert.deepEqual(next.waiting.map((w: Body) => w.story), ['12'], 'd2 needs d1');
    assert.match(next.waiting[0].reason, /^waits for the demo ".+", which is not green yet$/);
    assert.equal((await p.see('d1')).state, 'in_progress');
    const held = await p.see('d2');
    assert.deepEqual([held.state, held.waiting_on], ['waiting', 'other work']);

    assert.equal((await p.flow('waiting', { story: 11, on: 'the product owner', reason: 'Which regions count?' })).status, 200);
    const asked = await p.see('d1');
    assert.deepEqual([asked.state, asked.waiting_on, asked.reason], ['waiting', 'the product owner', '#11: Which regions count?']);
    await p.flow('waiting', { story: 11, on: null });
    assert.equal((await p.see('d1')).state, 'in_progress');

    assert.equal((await p.check('d1')).status, 409, 'its story is not done');
    assert.deepEqual((await p.done(11)).body.demos_to_check, [{ map: MAP, demo: 'd1' }]);
    assert.deepEqual([(await p.see('d1')).state, (await p.see('d1')).to_check], ['in_progress', true], 'done stories alone are not green');
    await p.check('d1', false);
    assert.match((await p.see('d1')).reason!, /checks failed/);
    await p.check('d1');
    assert.equal((await p.see('d1')).state, 'done', 'nobody has to accept a demo that needs no person');
    assert.deepEqual((await p.next([{ story: 12, ...at('d2') }])).start, ['12'], 'and what needs it may start');

    assert.equal((await p.flow('finish', { story: 11, outcome: 'reopened' })).status, 200);
    assert.equal((await p.see('d1')).state, 'waiting');
    await p.next([{ story: 11 }]);
    await p.done(11);
    assert.equal((await p.see('d1')).state, 'in_progress', 'the old check does not count for the new work');
    await p.check('d1');
    assert.equal((await p.see('d1')).state, 'done');
    await p.next([{ story: 15, ...at('d1') }]);
    assert.equal((await p.see('d1')).state, 'in_progress', 'and a story added to it takes it back too');
  } finally { p.close(); }
});

/** d2 built and checked, so it is ready to try. */
async function readyToTry(flowRunner?: FlowRunner) {
  const p = await portal(undefined, flowRunner);
  await p.next([{ story: 11, ...at('d1') }]);
  await p.done(11);
  await p.check('d1');
  await p.next([{ story: 12, ...at('d2') }]);
  await p.done(12);
  await p.check('d2');
  return p;
}

test('an interactive demo waits for the team, and turns green when somebody on it signs off; the sign-off can be taken back', async () => {
  const p = await readyToTry();
  try {
    const ready = await p.see('d2');
    assert.deepEqual([ready.state, ready.waiting_on, ready.reason], ['waiting', 'your team', 'Ready to try.']);
    assert.deepEqual(ready.try_it!.steps, ['Open the delivery log and find the retried event']);
    assert.equal((await p.demos('dev.kim', 'sign-offs', { demo: 'd2' })).status, 400, 'what was seen is part of the record');
    const signed = await p.demos('dev.kim', 'sign-offs', { demo: 'd2', seen: 'The log shows two tries.' });
    assert.equal(signed.status, 201, 'anyone on the team may');
    const { by, note, commit, revision, delegation, at: when } = signed.body.sign_off;
    assert.deepEqual([by, note, commit, revision, delegation], [{ kind: 'person', id: 'dev.kim' }, 'The log shows two tries.', COMMIT, 1, undefined]);
    assert.ok(when);
    assert.equal((await p.see('d2')).state, 'done');
    await p.demos('pat.po', 'withdraw', { demo: 'd2', reason: 'Only one try on my phone.' });
    const back = await p.see('d2');
    assert.deepEqual([back.state, back.reason], ['waiting', 'The last answer was taken back: Only one try on my phone.']);
    assert.equal(((await p.as('pat.po', 'GET', `/api/demos/shop/${MAP}`)).body.history as unknown[]).length, 2, 'both stay on record');
    await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Two tries now.' });
    await p.flow('finish', { story: 12, outcome: 'reopened' });
    await p.next([{ story: 12 }]);
    await p.done(12);
    await p.check('d2');
    assert.equal((await p.see('d2')).state, 'waiting', 'reworked, so it is tried again');
  } finally { p.close(); }
});

test('the team can let a person or an agent sign off, for one demo or for all, and end it; nobody else can', async () => {
  const p = await readyToTry();
  try {
    const seen = { demo: 'd2', seen: 'I found the retried event.' };
    for (const who of ['out.sider', 'agent:tessa']) {
      assert.equal((await p.as(who, 'GET', `/api/demos/shop/${MAP}`)).status, who === 'out.sider' ? 404 : 403, who);
      assert.equal((await p.demos(who, 'sign-offs', seen)).status, 404, who);
      assert.equal((await p.as('dev.kim', 'POST', `/api/demos/shop/${MAP}/delegations`, { demo: 'd2', to: { kind: 'agent', id: 'nobody' } })).status, 400);
    }
    const toAgent = (await p.demos('dev.kim', 'delegations', { to: { kind: 'agent', id: 'tessa' } })).body.delegation;
    const toPerson = (await p.demos('pat.po', 'delegations', { demo: 'd2', to: { kind: 'person', id: 'out.sider' } })).body.delegation;
    assert.equal((await p.see('d2')).waiting_on, 'your team or tessa or out.sider');
    assert.deepEqual((await p.as('agent:flow', 'GET', '/api/products/shop/stories')).body.maps[0].demos[1].try_it.delegates, [{ kind: 'agent', id: 'tessa' }, { kind: 'person', id: 'out.sider' }], 'Flo sees whom to wake');

    // Somebody outside the team sees this map's demos and nothing else, and cannot pass it on.
    const page = await p.as('out.sider', 'GET', `/ui/demos/shop/${MAP}`);
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.text, /All maps/);
    const view = (await p.as('out.sider', 'GET', `/api/demos/shop/${MAP}`)).body;
    assert.deepEqual([view.on_team, view.may_sign, view.delegations, view.not_on_a_map], [false, ['d2'], undefined, undefined]);
    for (const path of ['/api/products/shop', '/api/products/shop/stories', '/ui/products/shop/maps', `/api/products/shop/maps/${MAP}/comments`]) assert.equal((await p.as('out.sider', 'GET', path)).status, 404, path);
    assert.equal((await p.demos('out.sider', 'delegations', { to: { kind: 'person', id: 'x' } })).status, 403);
    assert.equal((await p.demos('out.sider', 'withdraw', { demo: 'd2', reason: 'x' })).status, 403);

    assert.equal((await p.demos('agent:tessa', 'withdraw', { demo: 'd2', reason: 'x' })).status, 403, 'an agent can only sign off');
    const signed = await p.demos('agent:tessa', 'sign-offs', seen);
    assert.equal(signed.status, 201);
    assert.deepEqual([signed.body.sign_off.by, signed.body.sign_off.delegation], [{ kind: 'agent', id: 'tessa' }, toAgent.id]);
    assert.equal((await p.see('d2')).state, 'done', 'it counts fully');

    for (const d of [toAgent, toPerson]) assert.equal((await p.demos('dev.kim', `delegations/${d.id}/end`, {})).status, 200);
    assert.equal((await p.see('d2')).state, 'done', 'what was signed stays signed');
    assert.equal((await p.as('out.sider', 'GET', `/api/demos/shop/${MAP}`)).status, 404);
    assert.equal((await p.demos('agent:tessa', 'sign-offs', seen)).status, 404);
  } finally { p.close(); }
});

test('only an interactive demo that is ready can be signed off, and the team can say what has to be tried', async () => {
  const p = await portal();
  try {
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'x' })).body.error, 'demo_not_ready');
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd1', seen: 'x' })).body.error, 'demo_needs_no_sign_off');
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd9', seen: 'x' })).status, 400);
    await p.next([{ story: 12, ...at('d2') }, { story: 11, ...at('d1'), done: true }]);
    await p.check('d1');
    await p.next([{ story: 12 }]);
    await p.done(12);
    await p.check('d2');
    await p.demos('pat.po', 'interaction', { demo: 'd2', text: 'Ask two customers to find it.' });
    assert.deepEqual((await p.see('d2')).try_it!.steps, ['Ask two customers to find it.']);
  } finally { p.close(); }
});

test('a story without a place, or with one that is not on an approved map, is started and named, never hidden', async () => {
  const p = await portal();
  try {
    const next = await p.next([{ story: 20 }, { story: 21, map: MAP, demo: 'd77' }]);
    assert.deepEqual(next.start, ['20', '21']);
    assert.deepEqual(next.map_problems, [`#21: demo d77 is not on an approved map ${MAP} of this product`]);
    assert.deepEqual((await p.as('pat.po', 'GET', `/api/demos/shop/${MAP}`)).body.not_on_a_map.map((s: Body) => s.story), ['#20', '#21']);
    assert.equal((await p.flow('next', { phase: 7, stories: [{ story: 22, map: MAP }] })).status, 400);
  } finally { p.close(); }
});

test('it is all there after a restart, looking writes nothing, and the approved map is as it was', async () => {
  const first = await readyToTry();
  const files = () => readdirSync(first.dir, { recursive: true }).map(String).filter((f) => f.endsWith('.json')).sort().map((f) => [f, readFileSync(join(first.dir, f), 'utf8')]);
  await first.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' });
  first.close();
  const p = await portal(first.dir);
  try {
    const before = files();
    assert.equal((await p.see('d2')).state, 'done');
    const list = await p.as('pat.po', 'GET', '/ui/products/shop/maps');
    assert.match(list.text, /2 of 3 demos done/);
    const shown = (await p.as('pat.po', 'GET', `/ui/products/shop/maps/${MAP}`)).text;
    assert.match(shown, /id="map-progress".*2 of 3 demos done/s);
    // The map itself shows it too: a check on each done demo, and who signed it off.
    assert.equal(shown.match(/data-completed="true"/g)?.length, 2);
    assert.match(shown, /"sign_off": ?\{[^}]*"note": ?"Fine\."/);
    assert.ok(!(await p.as('pat.po', 'GET', '/ui/products/shop/maps')).text.includes('data-completed'));
    const page = await fetch(p.base + `/ui/demos/shop/${MAP}`, { headers: { cookie: await sessionCookieFor(p.base, 'pat.po') } });
    const [script] = inlineScripts(await page.text());
    const hash = createHash('sha256').update(script!, 'utf8').digest('base64');
    assert.ok(page.headers.get('content-security-policy')!.includes(`'sha256-${hash}'`), 'the browser may run the page\'s script');
    assert.deepEqual(files(), before);
    const stored = JSON.parse(readFileSync(join(first.dir, 'map-revisions', 'shop.json'), 'utf8')) as { revisions: Array<{ data: unknown }> };
    assert.deepEqual(stored.revisions.map((r) => r.data), [map()]);
  } finally { p.close(); }
});

test('a demo waits for a story that is not Ready yet, until it is built or dropped', async () => {
  const p = await portal();
  try {
    assert.deepEqual((await p.next([{ story: 11, ...at('d1') }, { story: 13, ready: false, ...at('d1') }])).start, ['11'], 'a story that is not Ready is not offered');
    assert.equal((await p.done(11)).body.demos_to_check, undefined);
    assert.equal((await p.check('d1')).status, 409);
    assert.equal((await p.flow('finish', { story: 13, outcome: 'dropped' })).status, 200);
    assert.equal((await p.see('d1')).to_check, true);
    assert.equal((await p.flow('finish', { story: 11, outcome: 'dropped' })).status, 409, 'what is done cannot be dropped');
    await p.check('d1');
    assert.equal((await p.see('d1')).state, 'done');
    // One that had started and was given back no longer holds the demo either.
    await p.next([{ story: 14, ...at('d3') }]);
    await p.flow('finish', { story: 14, outcome: 'released' });
    assert.equal((await p.see('d3')).waiting_on, 'Flo');
    await p.flow('finish', { story: 14, outcome: 'dropped' });
    assert.equal((await p.see('d3')).state, 'not_started');
    // Named again only because its issue still says which demo it was for: it stays dropped. Ready again, it counts.
    await p.next([{ story: 14, ready: false, ...at('d3') }]);
    assert.deepEqual((await p.see('d3')).stories, []);
    await p.next([{ story: 14, ...at('d3') }]);
    assert.equal((await p.see('d3')).state, 'in_progress');
    await p.next([{ story: 15, ready: false, ...at('d3') }]);
    await p.done(14);
    assert.deepEqual([(await p.see('d3')).waiting_on, (await p.see('d3')).reason], ['Flo', '#15 is not Ready yet']);
    assert.deepEqual((await p.flow('finish', { story: 15, outcome: 'dropped' })).body.demos_to_check.map((d: Body) => d.demo), ['d2', 'd3'], 'd2 has no story, and d1, which it needs, is green');
  } finally { p.close(); }
});

test('a demo nobody linked a story to is named when work waits for it, and turns green by its checks', async () => {
  const p = await portal();
  try {
    const next = await p.next([{ story: 12, ...at('d2') }]);
    assert.deepEqual([next.start, next.demos_without_stories], [[], [{ map: MAP, demo: 'd1' }]]);
    await p.check('d1');
    const after = await p.next([{ story: 12, ...at('d2') }]);
    assert.deepEqual([after.start, after.demos_without_stories], [['12'], undefined]);
  } finally { p.close(); }
});

test('an old check or sign-off does not come back when a story moves away or the checks failed in between', async () => {
  const p = await readyToTry();
  try {
    const signed = () => p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' });
    await signed();
    await p.check('d2', false);
    await p.check('d2');
    assert.equal((await p.see('d2')).state, 'waiting', 'tried again after its checks failed');
    await signed();
    assert.equal((await p.see('d2')).state, 'done');
    await p.flow('finish', { story: 12, outcome: 'reopened' });
    await p.next([{ story: 12, ready: false, ...at('d3') }]);
    assert.notEqual((await p.see('d2')).state, 'done');
  } finally { p.close(); }
});

test('a sign-off for work that has changed since the page was opened is refused, and a wait does not come back after a story is done', async () => {
  const p = await readyToTry();
  try {
    const { checked } = (await p.see('d2')).try_it!;
    await p.check('d2');
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'x', checked })).body.error, 'demo_changed');
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'x', checked: (await p.see('d2')).try_it!.checked })).status, 201);
    assert.equal((await p.flow('waiting', { story: 12, on: 'pat.po', reason: 'x' })).status, 409);
    await p.flow('waiting', { story: 40, on: 'pat.po', reason: 'x' });
    await p.next([{ story: 40, done: true, ...at('d3') }]);
    await p.flow('finish', { story: 40, outcome: 'reopened' });
    assert.equal((await p.see('d3')).waiting_on, 'Flo');
  } finally { p.close(); }
});

test('Flo is woken when a person signs off, takes it back, or gives an agent something to try; a failed wake loses nothing', async () => {
  const told: string[] = [];
  let fails = false;
  const run = (state: 'running' | 'failed') => ({ runId: 'r', state, progress: 'Flo was not started.', startedBy: 'x', ...(state === 'failed' ? { failure: 'Flo is paused.' } : {}) });
  const p = await readyToTry({
    start: async () => run('running'),
    demoChanged: async ({ change, authorization, product }) => { told.push(`${product.productId} ${change.map} ${change.demo ?? 'all'} ${change.change} by ${authorization.principal}`); return run(fails ? 'failed' : 'running'); },
  });
  try {
    await p.demos('pat.po', 'delegations', { demo: 'd2', to: { kind: 'person', id: 'out.sider' } });
    assert.deepEqual(told, [], 'a person is not Flo\'s to wake');
    await p.demos('pat.po', 'delegations', { to: { kind: 'agent', id: 'tessa' } });
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' })).body.flo_not_told, undefined);
    fails = true;
    const back = await p.demos('dev.kim', 'withdraw', { demo: 'd2', reason: 'Not fine.' });
    assert.deepEqual([back.status, back.body.flo_not_told, (await p.see('d2')).state], [200, 'Flo is paused.', 'waiting']);
    assert.deepEqual(told, [`shop ${MAP} all delegated by pat.po`, `shop ${MAP} d2 signed-off by pat.po`, `shop ${MAP} d2 taken-back by dev.kim`]);
  } finally { p.close(); }
});

test('a file that cannot be read stops the start and is left as it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'map-progress-'));
  mkdirSync(join(dir, 'map-progress'));
  writeFileSync(join(dir, 'map-progress', 'shop.json'), '{ "links": 5 }');
  assert.throws(() => new MapProgressStore({ dataDir: dir }), /shop\.json does not hold a list of links/);
  assert.equal(readFileSync(join(dir, 'map-progress', 'shop.json'), 'utf8'), '{ "links": 5 }');
});

test('a demo that only shows what others built is checked after them, and again when they were', async () => {
  const p = await portal();
  try {
    assert.equal((await p.check('d2')).status, 409, 'd1 is not green');
    await p.next([{ story: 11, ...at('d1') }]);
    await p.done(11);
    assert.deepEqual((await p.check('d1')).body.demos_to_check, [{ map: MAP, demo: 'd2' }], 'named although no story waits for it');
    await p.check('d2');
    await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' });
    assert.equal((await p.see('d2')).state, 'done');
    await p.flow('finish', { story: 11, outcome: 'reopened' });
    assert.notEqual((await p.see('d2')).state, 'done');
    await p.next([{ story: 11 }]);
    await p.done(11);
    await p.check('d1');
    assert.deepEqual([(await p.see('d2')).state, (await p.see('d2')).to_check], ['in_progress', true]);
  } finally { p.close(); }
});

test('the map is drawn with what the portal knows of its demos, never with what the map says of them', () => {
  const data = map();
  data.demos[0].completed = true;
  data.demos[0].sign_off = { by: 'Archie', at: '2026-10-01' };
  const before = structuredClone(data);
  const at = '2027-01-01T10:00:00.000Z';
  const demo = (id: string, more: Partial<DemoProgress>): DemoProgress => ({ demo: id, name: id, interactive: true, state: 'not_started', stories: [], ...more });
  const ids: string[] = data.demos.map((d: Body) => d.id);
  const shown = withProgress(data, { map: MAP, revision: 1, done: 0, total: 3, demos: [demo(ids[0]!, {}), demo(ids[1]!, { state: 'waiting', waiting_on: 'your team', reason: 'Ready to try.', since: at }), demo(ids[2]!, { state: 'in_progress', since: at })] }) as Body;
  assert.deepEqual(shown.demos.map((d: Body) => [d.completed, d.sign_off, d.progress]), [
    [undefined, undefined, undefined], [undefined, undefined, { state: 'waiting', waiting_on: 'your team', reason: 'Ready to try.', since: at }], [undefined, undefined, { state: 'in_progress', since: at }],
  ]);
  assert.deepEqual(data, before);
  assert.equal(withProgress(data, undefined), data);
});

test('a demo that was tried and is not right goes back to work, and nobody is asked to try it until it was checked again', async () => {
  const told: string[] = [];
  const p = await readyToTry({ start: async () => { throw new Error('unused'); }, demoChanged: async ({ change }) => { told.push(change.change); return { runId: 'r', state: 'running', progress: '', startedBy: 'x' }; } });
  try {
    await p.demos('pat.po', 'delegations', { demo: 'd2', to: { kind: 'agent', id: 'tessa' } });
    await p.demos('dev.kim', 'delegations', { demo: 'd2', to: { kind: 'agent', id: 'tessa' } });
    assert.equal((await p.demos('agent:tessa', 'sign-offs', { demo: 'd2', seen: 'The log stays empty.', right: false })).status, 201);
    const state = await p.see('d2');
    assert.deepEqual([state.state, state.reason, state.try_it], ['in_progress', 'Tried by tessa, and it is not right yet: The log stays empty.', undefined]);
    assert.equal((await p.demos('agent:tessa', 'sign-offs', { demo: 'd2', seen: 'x' })).body.error, 'demo_not_ready');
    assert.equal((await p.demos('pat.po', 'withdraw', { demo: 'd2', reason: 'She looked at the wrong product.' })).status, 200);
    assert.ok((await p.see('d2')).try_it, 'an answer given by mistake can be taken back');
    await p.demos('agent:tessa', 'sign-offs', { demo: 'd2', seen: 'Still empty.', right: false });
    await p.check('d2');
    assert.ok((await p.see('d2')).try_it);
    await p.demos('pat.po', 'tell-flo', {});
    assert.deepEqual(told, ['delegated', 'taken-back', 'asked'], 'naming the same agent twice tells Flo once');
  } finally { p.close(); }
});

const NEW = 'epic-105';
const demoNow = async (p: Awaited<ReturnType<typeof portal>>, demo: string, map = NEW): Promise<DemoProgress> => ((await p.as('pat.po', 'GET', `/api/demos/shop/${map}`)).body as unknown as MapProgress).demos.find((d) => d.demo === demo)!;

test('when a changed map is approved, a demo that is the same keeps its stories, checks and sign-off; a changed one starts anew', async () => {
  const p = await readyToTry();
  try {
    await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Two tries.' });
    await p.next([{ story: 13, ...at('d3') }, { story: 14, ready: false, ...at('d3') }]);
    const files = () => readFileSync(join(p.dir, 'map-progress', 'shop.json'), 'utf8');
    const before = files();
    await p.change(105, (m) => {
      m.demos[2].actions[0].summary = 'POST a replay twice and compare the stored rows';
      Object.assign(m.demos[1], { demo: 7, phase: 5, status: 'Done', status_tone: 'success', completed: true, progress: { state: 'waiting' } });
    });
    const d2 = await demoNow(p, 'd2');
    assert.deepEqual([d2.state, d2.stories, d2.signed_off!.note, d2.signed_off!.signed_on], ['done', [{ story: '12', state: 'done' }], 'Two tries.', MAP]);
    assert.equal((await demoNow(p, 'd1')).state, 'done');
    assert.deepEqual([(await demoNow(p, 'd3')).state, (await demoNow(p, 'd3')).stories], ['not_started', []]);
    const { left_behind: left, map: shown } = (await p.as('pat.po', 'GET', `/api/demos/shop/${MAP}`)).body;
    assert.equal(shown, NEW, 'the earlier map leads to the one that counts');
    const reason = `demo d3 of ${MAP} was changed on ${NEW}, which the team approved after it. Different: steps`;
    assert.deepEqual(left, [{ story: '#13', state: 'running', reason }, { story: '#14', state: 'not_started', reason }]);
    assert.equal(files(), before, 'no record is rewritten');

    // Flo still names the earlier map, because the stories do. That changes nothing for a demo that is the same.
    const next = await p.next([{ story: 12, done: true, ...at('d2') }, { story: 13, ...at('d3') }, { story: 14, ...at('d3') }]);
    assert.deepEqual([next.start, next.map_problems, next.demos_to_check], [[], undefined, undefined]);
    assert.deepEqual(next.waiting, [{ story: '14', reason: `is not Ready: ${reason}` }], 'the running one goes on');
    await p.next([{ story: 12, done: true, map: NEW, demo: 'd2' }]);
    assert.equal((await demoNow(p, 'd2')).state, 'done', 'nor when the story names the new map by now');
    assert.equal((await p.done(13)).body.demos_to_check, undefined, 'what was built for the old demo does not make the new one green');
    assert.equal((await p.check('d3')).body.error, 'demo_changed');
    assert.deepEqual((await p.as('agent:flow', 'GET', '/api/products/shop/stories')).body.maps.map((m: Body) => m.map), [NEW]);

    // A story for the new demo runs as on any map.
    assert.deepEqual((await p.next([{ story: 15, map: NEW, demo: 'd3' }])).start, ['15']);
    assert.deepEqual((await p.done(15)).body.demos_to_check, [{ map: NEW, demo: 'd3' }]);
    // Rework of a demo that is the same: a check on either map counts, and it is tried again.
    await p.flow('finish', { story: 12, outcome: 'reopened' });
    await p.next([{ story: 12, ...at('d2') }]);
    await p.done(12);
    await p.check('d2');
    assert.ok((await demoNow(p, 'd2')).try_it);

    const page = await fetch(p.base + `/ui/demos/shop/${MAP}`, { redirect: 'manual', headers: { cookie: await sessionCookieFor(p.base, 'pat.po') } });
    assert.deepEqual([page.status, page.headers.get('location')], [303, `/ui/demos/shop/${NEW}`]);
    assert.match((await p.as('pat.po', 'GET', `/ui/products/shop/maps/${MAP}`)).text, /approved a changed map after this one, epic-105, and that one counts now: 1 of 3 demos done/);
    assert.match((await p.as('pat.po', 'GET', `/ui/products/shop/maps/${NEW}`)).text, /id="map-progress"[^>]*>1 of 3 demos done/);
  } finally { p.close(); }
});

test('whom the team named on the earlier map may sign off the demos that are the same, and no other', async () => {
  const p = await readyToTry();
  try {
    await p.demos('pat.po', 'interaction', { demo: 'd2', text: 'Ask two customers.' });
    const tessa = (await p.demos('pat.po', 'delegations', { to: { kind: 'agent', id: 'tessa' } })).body.delegation;
    await p.change(105, (m) => { m.demos.push({ ...structuredClone(m.demos[1]), id: 'd4', demo: 4 }); m.demos[2].actions = structuredClone(m.demos[1].actions); });
    assert.deepEqual((await p.as('agent:tessa', 'GET', `/api/demos/shop/${MAP}`)).status, 403, 'as before');
    const d2 = await demoNow(p, 'd2');
    assert.deepEqual([d2.waiting_on, d2.try_it!.steps], ['your team or tessa', ['Ask two customers.']]);
    await p.demos('pat.po', 'interaction', { demo: 'd2', text: '' });
    assert.deepEqual((await demoNow(p, 'd2')).try_it!.steps, ['Open the delivery log and find the retried event']);
    assert.equal((await p.demos('pat.po', 'interaction', { demo: 'd3', text: 'x' })).body.error, 'demo_changed', 'said on the page of the earlier map');
    for (const demo of ['d3', 'd4']) assert.equal((await p.as('agent:tessa', 'POST', `/api/demos/shop/${NEW}/sign-offs`, { demo, seen: 'x' })).body.error, 'not_delegated', demo);
    assert.equal((await p.demos('agent:tessa', 'sign-offs', { demo: 'd2', seen: 'It works.' })).status, 201);
    assert.equal((await demoNow(p, 'd2')).state, 'done');
    assert.equal((await p.as('pat.po', 'POST', `/api/demos/shop/${NEW}/delegations/${tessa.id}/end`, {})).status, 200);
    assert.equal((await p.demos('agent:tessa', 'sign-offs', { demo: 'd2', seen: 'x' })).status, 404);
  } finally { p.close(); }
});

test('a sign-off from before failed checks does not come back with a changed map', async () => {
  const p = await readyToTry();
  try {
    await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' });
    await p.check('d2', false);
    await p.change(105, (m) => { m.demos[2].name = 'Another name'; });
    await p.flow('demo-check', { map: NEW, demo: 'd2', passed: true, commit: COMMIT, evidence: 'x' });
    assert.ok((await demoNow(p, 'd2')).try_it, 'it is tried again');
    // A third map with the same demo: it stays as it is.
    await p.change(106, () => {});
    assert.equal((await demoNow(p, 'd1', 'epic-106')).state, 'done');
    assert.ok((await demoNow(p, 'd2', 'epic-106')).try_it);
  } finally { p.close(); }
});

test('a demo that was changed and changed back is checked and signed off again', async () => {
  const p = await readyToTry();
  try {
    await p.demos('pat.po', 'sign-offs', { demo: 'd2', seen: 'Fine.' });
    await p.demos('pat.po', 'delegations', { demo: 'd2', to: { kind: 'agent', id: 'tessa' } });
    await p.change(105, (m) => { m.demos[1].demo_line = 'The log shows every try and why it failed'; });
    await p.next([{ story: 22, map: NEW, demo: 'd2' }]);
    await p.done(22);
    await p.flow('demo-check', { map: NEW, demo: 'd2', passed: false, commit: COMMIT, evidence: 'x' });
    await p.change(106, () => {});
    const d2 = await demoNow(p, 'd2', 'epic-106');
    assert.deepEqual([d2.state, d2.to_check, d2.stories, d2.signed_off], ['in_progress', true, [{ story: '12', state: 'done' }], undefined]);
    await p.flow('demo-check', { map: 'epic-106', demo: 'd2', passed: true, commit: COMMIT, evidence: 'x' });
    assert.equal((await demoNow(p, 'd2', 'epic-106')).waiting_on, 'your team');
  } finally { p.close(); }
});

test('work on a demo that was changed ends with its round, and the new demo is not checked before it has a story', async () => {
  const p = await readyToTry();
  try {
    await p.next([{ story: 13, ...at('d3') }]);
    await p.next([{ story: 14, ...at('d3') }]);
    await p.change(105, (m) => { m.demos[2].name = 'Replay twice'; });
    const seen = await demoNow(p, 'd3');
    assert.deepEqual([seen.state, seen.to_check, seen.reason], ['not_started', undefined, 'The team changed this demo, and no story is linked to it as it is now. Before the change it had #13, #14.']);
    assert.equal((await p.next([])).demos_to_check, undefined);
    assert.equal((await p.flow('demo-check', { map: NEW, demo: 'd3', passed: true, commit: COMMIT, evidence: 'x' })).body.error, 'demo_not_built');
    const round = (await p.flow('next-round', { story: 13, head_sha: COMMIT })).body;
    assert.deepEqual([round.go, /^is not Ready: demo d3 of epic-104 was changed/.test(round.reason)], [false, true]);
    assert.deepEqual((await p.flow('finish', { story: 14, outcome: 'lost' })).body, { productId: 'shop', story: '14', outcome: 'released', retry: false });
    const next = await p.next([{ story: 13, ...at('d3') }, { story: 14, ...at('d3') }]);
    assert.deepEqual([next.start, next.resumed, next.waiting.map((w: Body) => w.story).sort()], [[], [], ['13', '14']]);
    const again = await p.flow('next-round', { story: 13, head_sha: COMMIT });
    assert.deepEqual([again.status, again.body.go], [200, false], 'Rev and Tessa can both send it back');
    // Its text names the new demo, and nobody has signed that yet: it waits, like any new story.
    assert.deepEqual((await p.next([{ story: 13, ready: false, map: NEW, demo: 'd3' }])).start, []);
    // Signed: it goes on there.
    assert.deepEqual((await p.next([{ story: 13, map: NEW, demo: 'd3' }])).start, ['13']);
    assert.equal((await demoNow(p, 'd3')).state, 'in_progress');
  } finally { p.close(); }
});

test('a page of the earlier map that is still open gives nobody more than the team saw, and naming somebody twice is ended once', async () => {
  const p = await readyToTry();
  try {
    const to = { kind: 'person', id: 'out.sider' };
    const first = (await p.demos('pat.po', 'delegations', { demo: 'd2', to })).body.delegation;
    await p.change(105, (m) => { m.demos.splice(2, 1); });
    assert.equal((await p.demos('pat.po', 'delegations', { to })).body.error, 'demo_changed');
    assert.equal((await p.demos('pat.po', 'sign-offs', { demo: 'd3', seen: 'x' })).body.error, 'demo_changed', 'a demo that is gone');
    assert.equal((await p.as('pat.po', 'POST', `/api/demos/shop/${NEW}/delegations`, { demo: 'd2', to })).body.delegation.id, first.id);
    assert.equal((await p.as('out.sider', 'GET', `/api/demos/shop/${NEW}`)).status, 200);
    assert.equal((await p.as('pat.po', 'POST', `/api/demos/shop/${NEW}/delegations/${first.id}/end`, {})).status, 200);
    assert.equal((await p.as('out.sider', 'GET', `/api/demos/shop/${NEW}`)).status, 404);
  } finally { p.close(); }
});

test('a story that stopped before its demo was changed waits on the new demo for what that one needs', async () => {
  const p = await portal();
  try {
    await p.next([{ story: 11, ...at('d1') }, { story: 13, ...at('d3') }]);
    const cap = async (usd: number) => assert.equal((await p.as('pat.po', 'PUT', '/api/products/shop/config', { review: { round_budget_usd: usd } })).status, 200);
    const state = async () => ((await p.as('agent:flow', 'GET', '/api/products/shop/stories')).body.stories as Body[]).find((x) => x.story === '13')!.state;
    await cap(1);
    assert.equal((await p.as('agent:flow', 'POST', '/api/runs/finish', { productId: 'shop', runId: 'rev-1', costUsd: 2, agent: 'rev', story: 13 })).status, 200);
    assert.equal((await p.flow('next-round', { story: 13, head_sha: COMMIT })).body.go, false);
    assert.equal(await state(), 'stopped', 'its budget is spent');
    await p.change(105, (m) => { m.demos[2].name = 'Replay twice'; m.edges.push({ from: 'd1', to: 'd3', label: 'delivers', intent: 'A replay needs a delivery that works' }); });
    await cap(9);
    assert.deepEqual((await p.next([{ story: 13, ready: false, map: NEW, demo: 'd3' }])).start, [], 'not Ready yet');
    assert.equal(await state(), 'released');
    const next = await p.next([{ story: 13, map: NEW, demo: 'd3' }]);
    assert.deepEqual([next.start, next.waiting.map((w: Body) => w.reason)], [[], ['waits for the demo "Sign and deliver an event", which is not green yet']]);
  } finally { p.close(); }
});

test('a changed demo is not green while a story that names it still ends its round on the old one', async () => {
  const first = await portal();
  await first.next([{ story: 13, ...at('d3') }]);
  await first.change(105, (m) => { m.demos[2].name = 'Replay twice'; });
  const both = [{ story: 13, ready: false, map: NEW, demo: 'd3' }, { story: 15, map: NEW, demo: 'd3' }];
  assert.deepEqual((await first.next(both)).start, ['15']);
  assert.equal((await first.done(15)).body.demos_to_check, undefined);
  assert.equal((await first.flow('demo-check', { map: NEW, demo: 'd3', passed: true, commit: COMMIT, evidence: 'x' })).body.error, 'demo_not_built');
  // Its last round ends, it is signed for the new demo, runs there, and is sent back like any other.
  assert.equal((await first.flow('next-round', { story: 13, head_sha: COMMIT })).body.go, false);
  assert.deepEqual((await first.next([{ ...both[0], ready: true }])).start, ['13']);
  assert.equal((await first.flow('next-round', { story: 13, head_sha: 'd'.repeat(40) })).body.go, true);
  first.close();
  const kept = JSON.parse(readFileSync(join(first.dir, 'map-progress', 'shop.json'), 'utf8')) as { links: Body[] };
  assert.deepEqual(kept.links.find((l) => l.story === '13'), { story: '13', map: NEW, demo: 'd3' });
});

test('a story whose text names the new demo while it still runs on the old one ends its round there first', async () => {
  for (const [ready, end] of [[false, 'next-round'], [true, 'next-round'], [false, 'lost'], [true, 'done']] as const) {
    const p = await portal();
    try {
      await p.next([{ story: 11, ...at('d1') }, { story: 13, ...at('d3') }]);
      await p.change(105, (m) => { m.demos[2].name = 'Replay twice'; m.edges.push({ from: 'd1', to: 'd3', label: 'delivers', intent: 'A replay needs a delivery that works' }); });
      const named = { story: 13, ready, map: NEW, demo: 'd3' };
      await p.next([named]);
      assert.deepEqual((await demoNow(p, 'd3')).stories, [{ story: '13', state: 'running' }], 'the new demo waits for it');
      if (end === 'done') {
        await p.done(13);
        await p.next([{ ...named, done: true }]);
        assert.deepEqual((await demoNow(p, 'd3')).stories, [{ story: '13', state: 'done' }], 'done, and written for the new demo: it counts there');
        continue;
      }
      const answer = (end === 'lost' ? await p.flow('finish', { story: 13, outcome: 'lost' }) : await p.flow('next-round', { story: 13, head_sha: COMMIT })).body;
      assert.equal(end === 'lost' ? answer.retry : answer.go, false, `${ready} ${end}`);
      const next = await p.next([named]);
      assert.deepEqual([next.start, next.waiting.map((w: Body) => w.reason)], [[], ready ? ['waits for the demo "Sign and deliver an event", which is not green yet'] : []]);
    } finally { p.close(); }
  }
});

test('without a token of its own the portal reads what stories cost with the sign-in of someone of the team, and the page says why a cost is not known', async () => {
  const sessions = new MemorySessionStore(), used: string[] = [];
  const grant = (accessToken: string) => ({ accessToken, clientId: 'c', tokenEndpoint: 'https://factory.example/token', resource: 'r' });
  const at = new Date().toISOString();
  const run = (runId: string) => ({ runId, agentId: 'acme-cody', state: 'WORKING', createdAt: at, updatedAt: at });
  let status = 403;
  const p = await portal(undefined, undefined, undefined, {
    sessions, factoryUrl: 'https://factory.example', factoryCosts: { agents: new Map([['acme-cody', 'cody']]) }, runChecks: { intervalMs: 20, limits: {}, serviceToken: () => undefined },
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      if (/ledger|runs/.test(pathname)) used.push(`${init?.method} ${new Headers(init?.headers).get('authorization')}`);
      const llm = (runId: string, costUsd: number) => ({ agentId: 'acme-cody', runId, type: 'llm', costUsd, timestamp: new Date().toISOString() });
      if (pathname === '/api/v1/ledger') return Response.json([llm('cody-1', 0.75), llm('cody-2', 9)], { status });
      const id = /^\/api\/v1\/runs\/(.+)$/.exec(pathname)?.[1];
      return id ? Response.json(run(id), { status }) : Response.json({}, { status: 404 });
    }) as typeof fetch,
  } as Partial<PortalDeps>);
  const see = async () => (await p.as('pat.po', 'GET', `/api/demos/shop/${MAP}`)).body;
  const until = async (ok: (b: Body) => boolean) => { let b: Body = {}; for (let i = 0; i < 250; i++) { b = await see(); if (ok(b)) return b; await new Promise((r) => setTimeout(r, 20)); } assert.fail(JSON.stringify([b.costs_note, b.story_totals])); };
  try {
    await p.next([{ story: 11, map: MAP, demo: 'd1' }]);
    for (const [runId, story] of [['cody-1', 11], ['cody-2', 12]]) assert.equal((await p.as('agent:flow', 'POST', '/api/runs/finish', { productId: 'shop', runId, agent: 'cody', story })).status, 200);
    sessions.create('out.sider', grant('not-of-the-team'));
    const nobody = await until((b) => Boolean(b.costs_note));
    assert.match(nobody.costs_note, /^Nobody of a product's team is signed in/);
    assert.deepEqual(used, [], 'somebody else\'s sign-in is not used');
    sessions.create('dev.kim', grant('kims'));
    assert.match((await until((b) => /HTTP 403/.test(b.costs_note ?? ''))).costs_note, /runs\.read and ledger\.read/);
    status = 200;
    const known = await until((b) => b.story_totals[0].runs > 0);
    assert.deepEqual([known.story_totals.map((s: Body) => [s.story, s.costUsd]), known.costs_note], [[['#11', 0.75]], undefined]);
    assert.deepEqual([...new Set(used)], ['GET Bearer kims'], 'it only reads');
    assert.match((await p.as('pat.po', 'GET', `/ui/demos/shop/${MAP}`)).text, /Why a cost is not known yet: /);
  } finally { p.close(); }
});

test('the team sees what each story took and cost, from its first start; somebody asked to sign off does not', async () => {
  const costs = new RunCostStore();
  const p = await portal(undefined, undefined, costs);
  const totals = async (who = 'pat.po') => (await p.as(who, 'GET', `/api/demos/shop/${MAP}`)).body.story_totals as Body[] | undefined;
  try {
    assert.deepEqual(await totals(), []);
    await p.next([{ story: 11, ...at('d1') }, { story: 13, ...at('d3') }]);
    const first = (await totals())!.find((s) => s.story === '#11')!;
    assert.deepEqual([first.state, first.costUsd, first.runs, first.done], ['running', 0, 0, undefined]);
    const row = (runId: string, story: string, costUsd: number, more: object = {}) => costs.record({ runId, productId: 'shop', story, costUsd, chargedAt: clock(), ...more });
    await row('r1', '11', 0.25);
    await row('r2', '11', 0.5, { factory: 'so-far' });
    await row('r3', '13', 4);
    await costs.record({ runId: 'r4', productId: 'other', story: '11', costUsd: 9, chargedAt: clock() });
    // It gives its place back and starts again: the time still counts from the first start.
    await p.flow('finish', { story: 11, outcome: 'released' });
    await p.next([{ story: 11, ...at('d1') }]);
    await p.done(11);
    const done = (await totals())!.find((s) => s.story === '#11')!;
    assert.deepEqual([done.state, done.started, done.costUsd, done.runs, done.soFar], ['done', first.started, 0.75, 2, true]);
    assert.ok(done.done > done.started);
    await p.as('pat.po', 'POST', `/api/demos/shop/${MAP}/delegations`, { demo: 'd2', to: { kind: 'person', id: 'out.sider' } });
    assert.equal(await totals('out.sider'), undefined);
  } finally { p.close(); }
});
