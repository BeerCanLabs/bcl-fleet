// Submitting a PRD starts Archie in the factory with the intent map skill; Archie's intent map becomes a
// draft map revision the owner reviews (docs/archie-intent-map.md, gap 11). The factory here is a local fake.
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { archieAgentIdFromEnv } from '../src/intake/factory-archie.ts';
import { intentMapFromResult, saidBy } from '../src/intake/archie-result.ts';
import { docx, p as p_ } from '../scripts/make-prd-files.ts';
import { freePort } from './helpers/free-port.ts';
import '../../fleet/test/no-lookup.ts';

type Call = { method: string; path: string; auth: string; body: unknown };

interface FactoryOpts { wakeStatus?: number; wakeState?: string; noRunId?: boolean }

async function fakeFactory(opts: FactoryOpts = {}) {
  const codes = new Map<string, { challenge: string; redirect: string }>();
  const tokens = new Set<string>();
  const calls: Call[] = [];
  const runs = new Map<string, Record<string, unknown>>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const url = new URL(req.url ?? '/', base);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let raw = '';
    for await (const c of req) raw += c;
    if (url.pathname === '/.well-known/oauth-protected-resource') return json(200, { resource: base + '/api', authorization_servers: [base] });
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, { issuer: base, authorization_endpoint: base + '/authorize', token_endpoint: base + '/token', registration_endpoint: base + '/api/v1/auth/register' });
    }
    if (url.pathname === '/api/v1/auth/register' && req.method === 'POST') return json(201, { client_id: 'mcpc_portal' });
    if (url.pathname === '/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri')!);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      const code = 'code-' + Math.random().toString(36).slice(2);
      codes.set(code, { challenge: url.searchParams.get('code_challenge')!, redirect: url.searchParams.get('redirect_uri')! });
      back.searchParams.set('code', code);
      res.writeHead(302, { location: back.toString() });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const form = new URLSearchParams(raw);
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code);
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!entry || entry.challenge !== challenge) return json(400, { error: 'invalid_grant' });
      n += 1;
      const t = 'tok-' + n;
      tokens.add(t);
      return json(200, { access_token: t, refresh_token: 'rt-' + n, expires_in: 600 });
    }
    const bearer = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (url.pathname === '/api/v1/whoami') {
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      return json(200, { actor: 'user:pat.po', roles: [] });
    }
    const wake = url.pathname.match(/^\/api\/v1\/agents\/([^/]+)\/wake$/);
    if (wake && req.method === 'POST') {
      calls.push({ method: 'POST', path: url.pathname, auth: bearer, body: raw ? JSON.parse(raw) : null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      if (opts.wakeStatus && opts.wakeStatus !== 202) return json(opts.wakeStatus, { error: 'refused' });
      const runId = 'run-' + calls.filter((c) => c.method === 'POST').length;
      const run = { runId, agentId: wake[1], state: opts.wakeState ?? 'STARTING' };
      runs.set(runId, { ...run, state: 'WORKING' });
      return json(202, opts.noRunId ? { agentId: wake[1] } : run);
    }
    const get = url.pathname.match(/^\/api\/v1\/runs\/([^/]+)$/);
    if (get && req.method === 'GET') {
      calls.push({ method: 'GET', path: url.pathname, auth: bearer, body: null });
      if (!tokens.has(bearer)) return json(401, { error: 'unauthorized' });
      const run = runs.get(get[1]!);
      return run ? json(200, run) : json(404, { error: 'not_found' });
    }
    return json(404, { error: 'not_found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, url, calls, runs };
}

const cookieOf = (res: Response, name: string) =>
  (res.headers.getSetCookie() ?? []).map((c) => (c.split(';')[0] ?? '')).find((c) => c.startsWith(name + '=')) ?? '';

async function startPortal(factoryUrl: string | null, dataDir?: string) {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const registry = new InMemoryProductRegistry();
  const stores = {
    intake: new ArchieIntakeStore({ dataDir }),
    drafts: new DraftStore({ dataDir }),
    archieRuns: new ArchieRunStore({ dataDir }),
    revisions: new MapRevisionStore({ dataDir }),
    locks: new MapLockStore({ dataDir }),
  };
  const app = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'unused',
    devTypedLogin: !factoryUrl,
    isAdmin: () => false,
    factorySignIn: factoryUrl ? new FactorySignIn({ factoryUrl, publicUrl: base }) : null,
    ...(factoryUrl ? { factoryUrl } : {}),
    ...stores,
  });
  await new Promise<void>((r) => app.listen(port, '127.0.0.1', r));
  return { app, base, registry, ...stores };
}

async function factorySignIn(base: string): Promise<string> {
  const start = await fetch(base + '/auth/factory/start?returnTo=%2Fui%2Fproducts', { redirect: 'manual' });
  const login = cookieOf(start, 'portal_login');
  const auth = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const cb = new URL(auth.headers.get('location')!);
  const back = await fetch(base + cb.pathname + cb.search, { redirect: 'manual', headers: { cookie: login } });
  const session = cookieOf(back, 'portal_session');
  assert.ok(session, 'factory sign-in creates a portal session');
  return session;
}

async function typedSignIn(base: string, principal: string): Promise<string> {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/products' }),
    redirect: 'manual',
  });
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

async function register(base: string, cookie: string) {
  const reg = await fetch(base + '/portal-api/products', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'Pantry List', repos: ['example-org/pantry-list'], techLead: 'user:pat.po', pm: 'user:pat.po',
      team: [{ id: 'user:pat.po', role: 'product_owner' }],
    }),
  });
  assert.ok(reg.status < 300, 'product registered: ' + reg.status);
}

const PRD = readFileSync(new URL('../../docs/ga-test-product/PRD.md', import.meta.url), 'utf8');
/** The sample names the fleet's own repo; here it is the product's map. */
const epicExample = () => {
  const map = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-18-grooming.json', import.meta.url), 'utf8'));
  return { ...map, epic: { ...map.epic, repo: 'example-org/pantry-list' } };
};
const epic = (n: number, title: string) => {
  const e = epicExample();
  e.epic.number = n;
  e.epic.title = title;
  return e;
};
const initiativeExample = () => JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/initiative-onboarding-planning.json', import.meta.url), 'utf8'));

function archieReply(block: unknown): { reply: string } {
  return { reply: 'Here is the intent map for Pantry List.\n\n```json\n' + JSON.stringify(block, null, 2) + '\n```\n' };
}

const submitForm = (base: string, cookie: string, prd: string) =>
  fetch(base + '/ui/products/pantry-list/prd', {
    method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ prd }), redirect: 'manual',
  });

async function closeAll(...servers: Server[]) {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
}

test('Archie agent id follows the installer company rule', () => {
  assert.equal(archieAgentIdFromEnv({}, 'https://factory-dashboard.dalesackrider.com'), 'factory-dashboard-archie');
  assert.equal(archieAgentIdFromEnv({ PORTAL_FLEET_COMPANY: 'acme', PORTAL_FLOW_AGENT_ID: 'other-flow' }, 'https://x.example'), 'acme-archie');
  assert.equal(archieAgentIdFromEnv({ PORTAL_ARCHIE_AGENT_ID: 'beercanlabs-archie' }, 'https://x.example'), 'beercanlabs-archie');
});

test('the intent map is read from Archie reply block, an object result, or a bare map, and invalid maps are refused', () => {
  const e1 = epic(1, 'Pantry list');
  const fromReply = intentMapFromResult(archieReply({ intentMap: { initiative: null, epics: [e1] } }));
  assert.equal(fromReply.epics.length, 1);
  assert.equal(fromReply.epics[0]!.mapId, 'epic-1');
  assert.equal(fromReply.initiative, null);
  const bare = intentMapFromResult({ result: e1 });
  assert.equal(bare.epics[0]!.json.kind, 'epic-map');
  const init = initiativeExample();
  const multi = intentMapFromResult({ content: [{ type: 'text', text: archieReply({ intentMap: { initiative: init, epics: [epic(25, 'Epic A'), epic(18, 'Epic B'), epic(42, 'Epic C'), epic(40, 'Epic D')] } }).reply }] });
  assert.ok(multi.initiative);
  assert.equal(multi.epics.length, 4);
  assert.throws(() => intentMapFromResult({ reply: 'I could not read the PRD.' }), /no intent map/);
  assert.throws(() => intentMapFromResult(archieReply({ intentMap: { initiative: null, epics: [{ kind: 'epic-map', version: 1 }] } })), /not valid/);
});

test('a PRD sent as a file reaches Archie as the text that is stored and shown', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    const form = new FormData();
    form.append('prd', '');
    form.append('file', new File([new Uint8Array(docx(p_('Pantry list', 'Heading1') + p_('Cooks see what is left.')))], 'Pantry.docx'));
    const res = await fetch(`${p.base}/ui/products/pantry-list/prd`, { method: 'POST', headers: { cookie }, body: form, redirect: 'manual' });
    assert.equal(res.status, 303);
    const input = wokenWith((ff.calls.filter((c) => c.method === 'POST').at(-1)!.body as { input: Record<string, any> }).input);
    assert.equal(input.prd.trim(), '# Pantry list\n\nCooks see what is left.');
    const page = await (await fetch(p.base + res.headers.get('location'), { headers: { cookie } })).text();
    assert.match(page, /Cooks see what is left\./);
  } finally { await closeAll(p.app, ff.server); }
});

test('submitting a PRD starts Archie in the factory with the PRD and the intent map skill, using the person factory token; the portal drafts nothing', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    const wakesBefore = ff.calls.filter((c) => c.method === 'POST').length;
    const res = await submitForm(p.base, cookie, PRD);
    assert.equal(res.status, 303);
    const sessionUrl = res.headers.get('location')!;
    assert.match(sessionUrl, /\/ui\/products\/pantry-list\/archie\//);
    const wakes = ff.calls.filter((c) => c.method === 'POST');
    assert.equal(wakes.length, wakesBefore + 1);
    const call = wakes.at(-1)!;
    assert.match(call.path, /\/api\/v1\/agents\/[^/]*-archie\/wake$/);
    assert.ok(call.auth.startsWith('tok-'), 'wake uses the signed-in person factory token');
    const input = wokenWith((call.body as { input: Record<string, any> }).input);
    assert.deepEqual(input.event, { type: 'prd-submitted', product: 'pantry-list' });
    assert.equal(input.prd.trim(), PRD.trim());
    assert.equal(input.skill.id, 'intent-map');
    assert.equal(input.skill.source, 'BeerCanLabs/intent-map');
    assert.deepEqual(input.skill, { id: 'intent-map', source: 'BeerCanLabs/intent-map', installed: true }, 'the skill is named; its text is not sent');
    assert.equal(input.submittedBy, 'user:pat.po');
    assert.equal(p.drafts.history('pantry-list').length, 0, 'the portal does not draft the map itself');

    const page = await (await fetch(p.base + sessionUrl, { headers: { cookie } })).text();
    assert.match(page, /Archie (started|is running) in the factory \(run run-/);
    assert.match(page, /data-archie-state="running"/);
    assert.doesNotMatch(page, /local stand-in drafted/);

    const runId = [...ff.runs.keys()].at(-1)!;
    const init = initiativeExample();
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: init, epics: [epic(25, 'Epic A'), epic(18, 'Epic B'), epic(42, 'Epic C'), epic(40, 'Epic D')] } }) });
    const done = await (await fetch(p.base + sessionUrl, { headers: { cookie } })).text();
    assert.match(done, /Archie finished in the factory \(run run-\d+\) and published draft revision 1: an initiative map with 4 epic maps\./);
    assert.match(done, /data-archie-state="succeeded"/);
    const draft = p.drafts.current('pantry-list')!;
    assert.equal(draft.runner, 'factory');
    assert.equal(draft.archieRunId, runId);
    assert.ok(draft.initiative);
    assert.equal(p.revisions.stored('pantry-list', 'epic-18').length, 1);
    assert.equal(p.revisions.stored('pantry-list', 'initiative').length, 1);

    const maps = await (await fetch(p.base + '/ui/products/pantry-list/maps', { headers: { cookie } })).text();
    assert.match(maps, /\/ui\/products\/pantry-list\/maps\/initiative/);
    const initPage = await fetch(p.base + '/ui/products/pantry-list/maps/initiative', { headers: { cookie } });
    assert.equal(initPage.status, 200);
    const epicPage = await (await fetch(p.base + '/ui/products/pantry-list/maps/epic-18', { headers: { cookie } })).text();
    assert.match(epicPage, /Archie published draft revision 1 from the factory/);

    const posts = ff.calls.filter((c) => c.method === 'POST').length;
    const approve = await fetch(p.base + '/api/products/pantry-list/maps/epic-18/approve', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(approve.status, 201);
    assert.equal(ff.calls.filter((c) => c.method === 'POST').length, posts);
    const locked = await (await fetch(p.base + '/ui/products/pantry-list/maps/epic-18', { headers: { cookie } })).text();
    assert.match(locked, /id="flow-go"/);
  } finally {
    await closeAll(p.app, ff.server);
  }
});

test('a second PRD of a product gives a map of its own, and the approved map stays on the list', async () => {
  const ff = await fakeFactory();
  const p = await startPortal(ff.url);
  /** A map of an epic that has no issue yet, so it says no number. */
  const unnumbered = (id: string, title: string) => {
    const map = epic(1, title);
    delete map.epic.number;
    map.epic.id = id;
    return map;
  };
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    const draw = async (...epics: unknown[]) => {
      const sent = await submitForm(p.base, cookie, PRD + `\nAsked again: ${ff.runs.size}\n`);
      const runId = [...ff.runs.keys()].at(-1)!;
      ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics } }) });
      return (await fetch(p.base + sent.headers.get('location')!, { headers: { cookie } })).text();
    };
    const listed = async () => [...(await (await fetch(p.base + '/ui/products/pantry-list/maps', { headers: { cookie } })).text()).matchAll(/<li><a href="[^"]*maps\/(epic-\d+)">([^<]*)</g)].map((m) => `${m[1]} ${m[2]}`);
    const wake = ff.calls.length;
    await draw(unnumbered('list', 'Keep a list'));
    assert.match(JSON.stringify(ff.calls.slice(wake).find((c) => /-archie\/wake$/.test(c.path))!.body), /prd-submitted/);
    assert.match(readFileSync(new URL('../../skills/rules/sheets/archie.md', import.meta.url), 'utf8'), /Leave `epic\.number` out while the epic has no issue/);
    assert.deepEqual(await listed(), ['epic-1 Keep a list']);
    await draw(unnumbered('list', 'Keep a list, redrawn'));
    assert.deepEqual(await listed(), ['epic-1 Keep a list, redrawn'], 'nobody approved the first, so it is drawn again');
    const approve = (map: string) => fetch(p.base + `/api/products/pantry-list/maps/${map}/approve`, { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await approve('epic-1')).status, 201);

    await draw(unnumbered('share', 'Share the list'), unnumbered('print', 'Print the list'));
    assert.deepEqual((await listed()).sort(), ['epic-1 Keep a list, redrawn', 'epic-2 Share the list', 'epic-3 Print the list']);
    assert.equal((await fetch(p.base + '/ui/products/pantry-list/maps/epic-1', { headers: { cookie } })).status, 200);
    assert.equal(p.revisions.stored('pantry-list', 'epic-1').length, 2, 'the approved map got no new revision');

    // A draft from before approved maps were kept: it has another epic's map in the approved one's place.
    const stale = p.drafts.current('pantry-list')!;
    stale.maps = [{ epicNumber: 1, file: 'epic-1.json', json: unnumbered('share', 'Share the list') }];
    await draw(unnumbered('share', 'Share the list'));
    assert.deepEqual((await listed()).sort(), ['epic-1 Keep a list, redrawn', 'epic-4 Share the list']);

    // The approved map drawn again without a change is not kept twice, also when its epic has an issue by now.
    const same = unnumbered('list', 'Keep a list, redrawn');
    assert.match(await draw({ ...same, version: 7, epic: { ...same.epic, number: 41 } }), /epic-1 is locked by approval/);
    assert.deepEqual((await listed()).sort(), ['epic-1 Keep a list, redrawn', 'epic-4 Share the list']);

    // A changed one is kept beside it as a proposed change, and drawn again in its own place until it is approved.
    const page = async (path: string) => (await fetch(p.base + '/ui/products/pantry-list/maps' + path, { headers: { cookie } })).text();
    assert.match(await draw(unnumbered('list', 'Keep another list')), /epic-5 is a proposed change to epic-1, which stays as the team approved it/);
    await draw(unnumbered('list', 'Keep two lists'));
    assert.deepEqual((await listed()).sort(), ['epic-1 Keep a list, redrawn', 'epic-5 Keep two lists']);
    assert.equal(p.revisions.stored('pantry-list', 'epic-1').length, 2);
    assert.match(await page(''), /Keep two lists<\/a> · Epic map · proposed change to <a href="[^"]*\/epic-1">epic-1<\/a>/);
    assert.match(await page('/epic-5'), /A proposed change to epic-1, which the team approved before/);
    assert.doesNotMatch(await page('/epic-1'), /change to epic/);
    assert.equal((await approve('epic-5')).status, 201);
    assert.match(await page(''), /Keep two lists<\/a> · Epic map · approved change to <a href="[^"]*\/epic-1">/);
    await draw(unnumbered('list', 'Keep three lists'), unnumbered('print', 'Print it in colour'));
    assert.deepEqual((await listed()).sort(), ['epic-1 Keep a list, redrawn', 'epic-5 Keep two lists', 'epic-6 Keep three lists', 'epic-7 Print it in colour']);
    assert.match(await page(''), /Keep three lists<\/a> · Epic map · proposed change to <a href="[^"]*\/epic-5">/);

    // Once the approval is for an epic issue, a map that names another issue is a change too, which the team can approve.
    p.locks.tieEpic('pantry-list', 'epic-1', 41);
    const numbered = (number: number) => { const map = unnumbered('list', 'Keep two lists'); map.epic.number = number; return map; };
    assert.match(await draw(numbered(41)), /epic-5 is locked by approval/);
    assert.match(await draw(numbered(40)), /epic-6 is a proposed change to epic-5/);
    assert.equal((await approve('epic-6')).status, 201);
  } finally {
    await closeAll(p.app, ff.server);
  }
});

/** Five maps of epics without issues, and an initiative map whose epics name them with `name`. */
function drawn(name: (id: string, place: number) => string, order = ['share', 'print', 'sort', 'scan', 'send']) {
  const initiative = initiativeExample();
  initiative.epics = initiative.epics.map((card: Record<string, unknown>, i: number) => { delete card.number; return { ...card, epic_map: name(['share', 'print', 'sort', 'scan', 'send'][i]!, i + 1) }; });
  const epics = order.map((id) => { const map = epic(1, 'Epic ' + id); delete map.epic.number; map.epic.id = id; return map; });
  return archieReply({ intentMap: { initiative, epics } });
}
/** Approved unless the last one is false; what they say is then the map given, or something no returned map says. */
const known = (...maps: Array<[number, string, number?, (false | Record<string, unknown>)?]>) => ({ maps: maps.map(([n, epicId, issue, approved]) => ({ n, epicId, issue: issue ?? null, approved: approved === false ? null : approved ? saidBy(approved) : 'something else' })), used: (n: number) => maps.some((m) => m[0] === n) });

test('an approved map with a title from before the skill\'s rule for titles may come back unchanged; a changed one has to meet the rule', () => {
  const map = JSON.parse(readFileSync(new URL('../../skills/intent-map/examples/complete-handoff.json', import.meta.url), 'utf8'));
  map.epic.title = 'Library branch pickup notices and reservation handover for members';
  const reply = (m: unknown) => archieReply({ intentMap: { initiative: null, epics: [m] } });
  assert.throws(() => intentMapFromResult(reply(map)), /epic\.title is 66 characters; keep it to 50 or fewer/);
  assert.deepEqual(intentMapFromResult(reply(map), known([3, map.epic.id, undefined, map])).epics.map((e) => e.mapId), ['epic-3']);
  const changed = { ...map, epic: { ...map.epic, outcome: 'Library members are told when a reserved book is ready.' } };
  assert.throws(() => intentMapFromResult(reply(changed), known([3, map.epic.id, undefined, map])), /epic\.title is 66 characters/);
});

test('an initiative map finds its epic maps by id, by the names Archie gave or by place, whatever numbers they are kept under', () => {
  const cards = initiativeExample().epics.map((c: { id: string }) => c.id) as string[];
  const linked = (out: ReturnType<typeof intentMapFromResult>) => cards.map((c) => out.epics.find((e) => e.mapId === out.links![c])!.json.epic as { id: string }).map((e) => e.id);
  for (const name of [(id: string) => id + '.json', (_: string, n: number) => `epic-${n}.json`, () => 'some-file.json']) {
    const out = intentMapFromResult(drawn(name), known([1, 'list'], [2, 'old']));
    assert.deepEqual(out.epics.map((e) => e.mapId), ['epic-3', 'epic-4', 'epic-5', 'epic-6', 'epic-7']);
    assert.deepEqual(linked(out), ['share', 'print', 'sort', 'scan', 'send']);
  }
  const mixed = intentMapFromResult(drawn((id) => id + '.json', ['print', 'share', 'scan', 'sort', 'send']));
  assert.deepEqual(linked(mixed), ['share', 'print', 'sort', 'scan', 'send'], 'also when the maps come in another order');
});

test('an epic whose map has another name, or was not drawn again, does not take the map of another', () => {
  const cards = initiativeExample().epics.map((c: { id: string }) => c.id) as string[];
  // The first names nothing, and the maps start with the second's.
  const odd = intentMapFromResult(drawn((id) => (id === 'share' ? 'sharing' : id) + '.json', ['print', 'share', 'sort', 'scan', 'send']));
  assert.deepEqual(cards.map((c) => odd.links![c]), ['epic-2', 'epic-1', 'epic-3', 'epic-4', 'epic-5']);
  const partly = intentMapFromResult(drawn((id) => id + '.json', ['print', 'sort', 'scan', 'send']), known([1, 'share']));
  assert.deepEqual(cards.map((c) => partly.links![c]), ['epic-1', 'epic-2', 'epic-3', 'epic-4', 'epic-5'], 'the approved map of an epic that was not drawn again');
  const gone = intentMapFromResult(drawn((id) => id + '.json', ['print', 'sort', 'scan', 'send']), known([1, 'share', undefined, false]));
  assert.equal(gone.links![cards[0]!], undefined, 'a map nobody approved does not stay, so nothing links to it');
});

test('a map never takes the place of another epic\'s map', () => {
  const map = (id: string, n?: number) => { const m = epic(n ?? 1, 'Epic ' + id); if (n === undefined) delete m.epic.number; m.epic.id = id; return m; };
  const places = (maps: unknown[], has: ReturnType<typeof known>) => intentMapFromResult(archieReply({ intentMap: { initiative: null, epics: maps } }), has).epics.map((e) => e.mapId);
  const has = known([1, 'list', undefined, map('list')], [2, 'draft', undefined, false], [18, 'grooming', 18, false], [19, 'done', 19]);
  assert.deepEqual(places([map('new')], has), ['epic-3']);
  assert.deepEqual(places([map('new'), map('draft'), map('list')], has), ['epic-3', 'epic-2', 'epic-1'], 'the same epics keep theirs');
  assert.deepEqual(places([{ ...map('list'), epic: { ...map('list').epic, outcome: 'Another outcome than the one the team approved' } }], has), ['epic-3'], 'an approved map drawn differently');
  const changed = map('list');
  changed.epic.title = 'Keep two lists';
  const twice = known([1, 'list', undefined, map('list')], [2, 'list', undefined, changed]);
  assert.deepEqual(places([map('list')], twice), ['epic-3'], 'going back to a map that was approved before the last one is a change');
  assert.deepEqual(places([changed], twice), ['epic-2']);
  assert.deepEqual(places([map('new', 1)], has), ['epic-3'], 'an issue number under which the portal keeps another epic');
  assert.deepEqual(places([map('new', 2)], has), ['epic-3'], 'also when nobody approved that one');
  assert.deepEqual(places([map('renamed', 18)], has), ['epic-18'], 'the same issue is the same epic');
  assert.deepEqual(places([map('made-up', 19)], has), ['epic-3'], 'unless its map is approved: the new one is not lost');
  assert.deepEqual(places([map('new'), map('other', 3)], has), ['epic-4', 'epic-3'], 'a number that is known goes first');
  assert.deepEqual(places([map('a'), map('b')], known()), ['epic-1', 'epic-2']);
});

test('a plain-language PRD is accepted for Archie in the factory; API answers 202 with the run', async () => {
  const ff = await fakeFactory({ wakeState: 'QUEUED' });
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    const res = await fetch(p.base + '/portal-api/products/pantry-list/prd', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: 'Pantry List: a website where a household keeps its pantry list, stored in a database.' }),
    });
    assert.equal(res.status, 202);
    const body = await res.json() as { archieRun: { state: string; runId: string; runner: string }; draft: unknown };
    assert.equal(body.archieRun.state, 'queued');
    assert.equal(body.archieRun.runner, 'factory');
    assert.equal(body.draft, null);
  } finally {
    await closeAll(p.app, ff.server);
  }
});

for (const [status, pattern] of [
  [403, /not allowed to start Archie/],
  [404, /Archie \([^)]*-archie\) is not installed on the factory/],
  [409, /paused or isolated/],
  [402, /budget is exceeded/],
  [412, /required secret is not bound/],
] as Array<[number, RegExp]>) {
  test('a refused start (' + status + ') is recorded plainly, publishes no map and does not fall back to the local stand-in', async () => {
    const ff = await fakeFactory({ wakeStatus: status });
    const p = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(p.base);
      await register(p.base, cookie);
      const res = await submitForm(p.base, cookie, PRD);
      assert.equal(res.status, 303);
      const page = await (await fetch(p.base + res.headers.get('location')!, { headers: { cookie } })).text();
      assert.match(page, pattern);
      assert.match(page, /data-archie-state="failed"/);
      assert.match(page, /submit the PRD again/);
      assert.equal(p.drafts.history('pantry-list').length, 0);
      const product = await (await fetch(p.base + '/ui/products/pantry-list', { headers: { cookie } })).text();
      assert.match(product, pattern);
    } finally {
      await closeAll(p.app, ff.server);
    }
  });
}

test('a start the factory accepts without a run id is a failure', async () => {
  const ff = await fakeFactory({ noRunId: true });
  const p = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    const res = await fetch(p.base + '/portal-api/products/pantry-list/prd', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ prd: PRD }),
    });
    assert.equal(res.status, 409);
    const body = await res.json() as { archieRun: { state: string; failure: string } };
    assert.equal(body.archieRun.state, 'failed');
    assert.match(body.archieRun.failure, /returned no run id/);
  } finally {
    await closeAll(p.app, ff.server);
  }
});

test('an unreachable factory is recorded as a failed start', async () => {
  const ff = await fakeFactory();
  const q = await startPortal(ff.url);
  try {
    const cookie = await factorySignIn(q.base);
    await register(q.base, cookie);
    await closeAll(ff.server);
    const res = await submitForm(q.base, cookie, PRD);
    const page = await (await fetch(q.base + res.headers.get('location')!, { headers: { cookie } })).text();
    assert.match(page, /factory could not be reached, so Archie was not started/);
    assert.equal(q.drafts.history('pantry-list').length, 0);
  } finally {
    await closeAll(q.app);
  }
});

for (const [name, finish, pattern] of [
  ['a failed run', { state: 'FAILED', error: 'model unavailable' }, /ended FAILED\. model unavailable/],
  ['a finished run without a map', { state: 'DONE', result: { reply: 'Sorry, I cannot help with that.' } }, /finished without a valid intent map: the result holds no intent map JSON block\. A possible cause: the factory did not say which skill versions Archie has, and with skills older than rules \d+\.\d+\.\d+ and plan-ops \d+\.\d+\.\d+ Archie does not know how to answer\./],
  ['a finished run with an invalid map', { state: 'DONE', result: { reply: '```json\n{"intentMap":{"initiative":null,"epics":[{"kind":"epic-map","version":1}]}}\n```' } }, /finished without a valid intent map: epic map 1 is not valid/],
] as Array<[string, Record<string, unknown>, RegExp]>) {
  test(name + ' is recorded as failed and publishes no map', async () => {
    const ff = await fakeFactory();
    const p = await startPortal(ff.url);
    try {
      const cookie = await factorySignIn(p.base);
      await register(p.base, cookie);
      const res = await submitForm(p.base, cookie, PRD);
      const runId = [...ff.runs.keys()].at(-1)!;
      ff.runs.set(runId, { runId, ...finish });
      const page = await (await fetch(p.base + res.headers.get('location')!, { headers: { cookie } })).text();
      assert.match(page, pattern);
      assert.match(page, /data-archie-state="failed"/);
      assert.equal(p.drafts.history('pantry-list').length, 0);
    } finally {
      await closeAll(p.app, ff.server);
    }
  });
}

test('without a factory the local stand-in drafts the map and says so', async () => {
  const p = await startPortal(null);
  try {
    const cookie = await typedSignIn(p.base, 'user:pat.po');
    await register(p.base, cookie);
    const res = await submitForm(p.base, cookie, PRD);
    assert.equal(res.status, 303);
    const page = await (await fetch(p.base + res.headers.get('location')!, { headers: { cookie } })).text();
    assert.match(page, /local stand-in/);
    assert.equal(p.drafts.current('pantry-list')?.runner, 'local-stand-in');
  } finally {
    await closeAll(p.app);
  }
});

test('sessions, drafts and Archie runs survive a portal restart when a data folder is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'archie-'));
  const ff = await fakeFactory();
  const p = await startPortal(ff.url, dir);
  let sessionUrl = '';
  try {
    const cookie = await factorySignIn(p.base);
    await register(p.base, cookie);
    sessionUrl = (await submitForm(p.base, cookie, PRD)).headers.get('location')!;
    const runId = [...ff.runs.keys()].at(-1)!;
    ff.runs.set(runId, { runId, state: 'DONE', result: archieReply({ intentMap: { initiative: null, epics: [epic(1, 'Pantry list')] } }) });
    await fetch(p.base + sessionUrl, { headers: { cookie } });
  } finally {
    await closeAll(p.app);
  }
  const again = await startPortal(ff.url, dir);
  try {
    assert.equal(again.drafts.current('pantry-list')?.runner, 'factory');
    assert.equal(again.archieRuns.latestForProduct('pantry-list')?.state, 'succeeded');
    assert.ok(again.intake.get(sessionUrl.split('/').at(-1)!));
  } finally {
    await closeAll(again.app, ff.server);
  }
});
