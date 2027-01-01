// Every page of the portal under a base path: each link, form, source and address its scripts call starts with it
// (docs/portal-sign-in.md, "The Portal as a factory add-on service"). The test takes the pages from the portal's own list of
// addresses and follows each link it finds, so a page or a panel that is new is looked at too.
import { Script } from 'node:vm';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { matchRoute, ROUTES } from '../src/access-policy.ts';
import { AiAccessDesk } from '../src/ai-access.ts';
import { rewriteDocument } from '../src/base-path.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { IdeaChatStore } from '../src/intake/idea-chat.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { PANELS_HERE, withGoPanel } from '../src/maps/go-panel.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore, SESSION_COOKIE } from '../src/session.ts';
import { draftsWithOwnMaps, publishOwnMaps } from './fixtures/own-maps.ts';
import { fakeFactory } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { approvalOf, TeamsFactory } from './helpers/teams-factory.ts';
import '../../fleet/test/no-lookup.ts';

const BASE = '/fleet', PAT = 'user:pat.po';
const ROUTE = '(?:ui|api|portal-api|auth|settings|healthz|readyz)(?![\\w-])';

/** What a browser would ask outside the base path: in an attribute, or quoted in a script or in the data of one. */
function outside(text: string): string[] {
  const attributes = [...text.matchAll(/\s(?:href|src|action|formaction|poster|srcset|data-[\w-]+)=["']?(\/[^"'\s>]*)/g)].map((m) => m[1]!);
  const quoted = [...text.matchAll(new RegExp(`(?:["'\`]|&quot;|&#39;)(\\/${ROUTE}[^"'\`\\s&]*)`, 'g'))].map((m) => m[1]!);
  return [...new Set([...attributes, ...quoted])].filter((a) => a !== BASE && !a.startsWith(BASE + '/') && !a.startsWith(BASE + '?'));
}
const unescape = (s: string) => s.replaceAll('&amp;', '&').replaceAll('&#39;', '\'').replaceAll('&quot;', '"');
const addresses = (page: string) => [...page.matchAll(/<(a|link|script|img)\b[^>]*?\s(?:href|src)="(\/[^"#]*)/g)].map((m) => unescape(m[2]!));
const forms = (page: string) => [...page.matchAll(/<form\b[^>]*>/g)].map((m) => ({ method: (/\smethod="(\w+)"/.exec(m[0])?.[1] ?? 'get').toUpperCase(), action: unescape(/\saction="([^"]*)"/.exec(m[0])?.[1] ?? '') })).filter((f) => f.action);

async function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-pages-')), teams = new TeamsFactory();
  teams.approval = approvalOf();
  const factory = await fakeFactory({ teams, who: PAT });
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const registry = new InMemoryProductRegistry(), sessions = new MemorySessionStore(), revisions = new MapRevisionStore(), locks = new MapLockStore(), archieRevisions = new ArchieRevisionStore(), intake = new ArchieIntakeStore(), aiAccess = new AiAccessDesk();
  // The second product's map is from before today's map rules, so its page is in the earlier design.
  const drafts = publishOwnMaps(draftsWithOwnMaps('library'), 'archive');
  const server = createPortal({
    registry, sessions, revisions, locks, archieRevisions, intake, comments: new MapCommentStore(), archieRuns: new ArchieRunStore(), ideaChats: new IdeaChatStore(), drafts, aiAccess,
    configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'unused', isAdmin: () => true, addonName: 'fleet', lostWorkDir: dir,
    factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: origin + BASE }), basePath: BASE, publicUrl: origin + BASE,
  } as Parameters<typeof createPortal>[0]);
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); factory.server.closeAllConnections(); factory.server.close(); rmSync(dir, { recursive: true, force: true }); });
  await registry.register({ name: 'Library', repos: ['acme/library'], techLead: PAT, pm: PAT, owner: PAT }, 5);
  await registry.register({ name: 'Archive', repos: ['acme/archive'], techLead: PAT, pm: PAT, owner: PAT }, 5);
  for (const id of ['library', 'archive']) await registry.recordNewProductSetup(id, { board: 'acme/projects/7', boardUrl: 'https://github.com/orgs/acme/projects/7', sdlcCommit: 'a'.repeat(40) });
  // Signed in as a browser is, at the factory.
  const start = await fetch(`${origin}${BASE}/auth/factory/start`, { redirect: 'manual' });
  const jar = (res: Response, name: string) => res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(name + '=')) ?? '';
  const there = await fetch(start.headers.get('location')!, { redirect: 'manual' });
  const back = await fetch(there.headers.get('location')!, { redirect: 'manual', headers: { cookie: jar(start, 'portal_login') } });
  const cookie = jar(back, SESSION_COOKIE);
  assert.ok(cookie, 'signed in');
  const ask = async (method: string, path: string, body?: unknown, who = cookie) => {
    const form = body instanceof URLSearchParams;
    const res = await fetch(origin + path, { method, redirect: 'manual', headers: { cookie: who, origin, ...(body === undefined || form ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }) });
    return { status: res.status, type: res.headers.get('content-type') ?? '', to: res.headers.get('location') ?? '', text: await res.text() };
  };
  return { factory, registry, revisions, locks, archieRevisions, intake, aiAccess, session: cookie.slice(SESSION_COOKIE.length + 1), sessions, ask };
}
type World = Awaited<ReturnType<typeof world>>;
const MAP = `${BASE}/api/products/library/maps/epic-40`, PAGE = `${BASE}/ui/products/library/maps/epic-40`, OLD = PAGE.replace('library', 'archive');
/** Only an approved map has it. */
const DEMOS = `${BASE}/ui/demos/library/epic-40`;

/** For both products an answered message, comments that were sent, and a second revision. */
function talked(w: World): void {
  const at = new Date().toISOString();
  for (const productId of ['library', 'archive']) {
    const record = { productId, mapId: 'epic-40', fromRevision: 1, sentBy: PAT, commentIds: [], archieAgentId: 'acme-archie', runId: 'run-x', state: 'succeeded', progress: 'Archie answered.', sentAt: at, updatedAt: at };
    w.archieRevisions.put({ ...record, id: `${productId}-1`, said: 'Leave it out.', answer: 'It is out.', publishedRevision: 2 } as never);
    w.archieRevisions.put({ ...record, id: `${productId}-2` } as never);
    const data = example();
    delete data.epic.repo;
    w.revisions.ensure(productId, 'epic-40', structuredClone(data));
    if (productId === 'archive') data.demos[0].demo = 99;
    w.revisions.publish({ productId, mapId: 'epic-40', data: { ...data, version: 2 }, summary: ['Changed.'], publishedBy: 'archie' });
  }
}
const example = () => JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-40-engagement-loop.json', import.meta.url), 'utf8'));

/** The scripts in a page that a browser cannot read. One wrong quote stops all of a script, and the page then waits for good. */
const brokenScripts = (page: string) => [...page.matchAll(/<script(?![^>]*\b(?:src|type="application\/json"))[^>]*>([\s\S]*?)<\/script>/g)].flatMap((m) => {
  try { new Script(m[1]!); return []; } catch (e) { return [`${(e as Error).message}: ${String((e as Error).stack).split('\n').slice(1, 2).join('').trim().slice(0, 160)}`]; }
});

/** Opens these pages and every one they link to, and looks at all their addresses. `notYet`: the pages that are not there yet, and have to say so. */
async function lookAtAll(w: World, from: string[], rulesSeen: Set<string>, notYet: string[] = []): Promise<Map<string, string>> {
  const pages = new Map<string, string>(), asked = new Set<string>(), wrong: string[] = [];
  for (const queue = from.map((to) => ({ to, on: 'the start' })); queue.length;) {
    const { to, on } = queue.shift()!;
    if (asked.has(to)) continue;
    asked.add(to);
    const inPortal = new URL(to, 'http://p.test').pathname.slice(BASE.length) || '/';
    const rule = matchRoute('GET', inPortal.split('/').filter(Boolean))?.rule;
    if (!rule) { wrong.push(`${to}, linked on ${on}, is no address of the portal`); continue; }
    rulesSeen.add(rule.path);
    const got = await w.ask('GET', to);
    // A page the walk starts from has to be there, whatever its kind, unless it is said that it is not yet.
    if (on === 'the start') assert.ok(got.status !== 404 || notYet.includes(to), `${to} answers 404`);
    if ((got.status === 404) !== notYet.includes(to)) wrong.push(`${to}, linked on ${on}, is ${got.status === 404 ? 'not' : 'already'} there`);
    if (got.to) { if (got.to.startsWith('/')) queue.push({ to: got.to, on: to }); continue; }
    if (!/html|javascript/.test(got.type)) continue;
    pages.set(to, got.text);
    wrong.push(...outside(got.text).map((a) => `${a} on ${to}`));
    wrong.push(...brokenScripts(got.text).map((why) => `a script on ${to} does not run: ${why}`));
    for (const f of forms(got.text)) {
      if (!f.action.startsWith(BASE + '/') || !matchRoute(f.method, f.action.slice(BASE.length).split(/[?#]/)[0]!.split('/').filter(Boolean))) wrong.push(`the form ${f.method} ${f.action} on ${to}`);
    }
    if (/html/.test(got.type)) queue.push(...addresses(got.text).filter((a) => a.startsWith(BASE)).map((a) => ({ to: a, on: to })));
  }
  assert.deepEqual([...new Set(wrong)], []);
  return pages;
}

test('under a base path every address on every page starts with it, and the go button works', async (t) => {
  const w = await world(t), rules = new Set<string>();
  talked(w);
  const sent = w.intake.open({ productId: 'library', actor: PAT, prd: 'A page with late books.' } as never);
  // The pages of the list of addresses, with this product and its map in them.
  const pages = ROUTES.filter((r) => /GET|\*/.test(r.methods) && (r.access === 'page' || (r.access === 'public' && r.path !== '/auth/factory/start')));
  const open = pages.map((r) => BASE + r.path.replace('/**', '/maps').replace(':product', 'library').replace(':id', 'library').replace(':map', 'epic-40'));
  const more = [PAGE, OLD, `${PAGE}/revisions/1`, `${BASE}/ui/products/library/maps/initiative`, `${BASE}/ui/products/library/drafts/maps/epic-40`, `${BASE}/ui/products/library/chat`, `${BASE}/ui/products/library/archie/${sent.id}`, `${BASE}/ui/products/library`, `${BASE}/ui/products/library/drafts`];

  const before = await lookAtAll(w, [...open, ...more], rules, [DEMOS]);
  assert.match(before.get(OLD)!, /in the earlier design/);
  for (const p of [PAGE, OLD]) assert.match(before.get(p)!, /id="archie-talk"[\s\S]*id="archie-revision-panel"/);
  assert.deepEqual(pages.map((r) => r.path).filter((p) => !rules.has(p)), [], 'each page was asked for');
  for (const p of more) assert.ok(before.has(p), `${p} was opened`);

  assert.equal((await w.ask('POST', `${MAP}/approve`, { revision: 2 })).status, 201);
  const approved = await lookAtAll(w, [PAGE, `${PAGE}/revisions/1`, DEMOS, `${BASE}/ui/products/library`, `${BASE}/ui/products/library/maps`], rules);
  const page = approved.get(PAGE)!;
  assert.equal((await w.ask('GET', DEMOS)).status, 200, 'the demos page is there');
  assert.ok(approved.has(DEMOS), 'the page of the demos was opened');
  assert.match(approved.get(DEMOS)!, /id="demos"/);
  for (const id of ['flow-go-panel', 'archie-revision-panel', 'archie-talk']) assert.ok(page.includes(`id="${id}"`), id);
  assert.ok(page.includes(`href="${BASE}/ui/demos/library/epic-40"`), 'See each demo');

  // Pressed as a browser presses it: the form's own address.
  const go = forms(page).find((f) => f.action.endsWith('/go'))!;
  assert.deepEqual(go, { method: 'POST', action: `${MAP}/go` });
  const pressed = await w.ask('POST', go.action, new URLSearchParams());
  assert.ok([200, 303].includes(pressed.status), pressed.text);
  assert.equal(w.factory.calls.filter((c) => c.path === '/api/v1/agents/acme-flow/wake').length, 1, 'Flo was started');
  // With the line that says that an AI acts for the person, which is on every page.
  const by = w.sessions.get(w.session)!, asked = w.aiAccess.start('AI')!, seen = w.aiAccess.look(asked.userCode, by);
  assert.ok(typeof seen === 'object');
  w.aiAccess.decide({ code: asked.userCode, proof: seen.proof, approve: true, by, sessionEndsAt: Date.now() + 3_600_000 });
  w.aiAccess.collect(asked.deviceCode);
  const last = await lookAtAll(w, [PAGE, OLD], rules);
  for (const p of [PAGE, OLD]) assert.match(last.get(p)!, /class="acts-for-you"/);
  // Somebody who is not signed in gets a page too.
  for (const p of [PAGE, `${BASE}/ui/products`, `${BASE}/ui/ai`, `${BASE}/`]) assert.deepEqual(outside((await w.ask('GET', p, undefined, '')).text), [], p);
});

test('a panel gets the base path on a map with marked parts and on one without, and the map\'s own text stays', () => {
  const panel = '<section><a href="/ui/demos/a/b">See each demo</a></section><!--portal--><script>fetch("/api/x")</script><!--/portal-->';
  const drawn = `<body><!--portal--><a href="/ui/products/a">Back</a>${PANELS_HERE}<!--/portal--><p title="/api/orders">"/api/orders"</p></body>`;
  const apart = `<body><!--portal--><a href="/ui/products/a">Back</a><!--/portal-->${PANELS_HERE}<p title="/api/orders">"/api/orders"</p></body>`;
  for (const page of [apart, drawn, '<body><a href="/ui/products/a">Back</a></body>', '<body><!--portal--><a href="/ui/products/a">Back</a><!--/portal--><p>"/api/orders"</p></body>']) {
    // More than one panel, as a map has them.
    const out = rewriteDocument(withGoPanel(withGoPanel(page, panel), panel), BASE);
    assert.deepEqual(outside(out.replaceAll('"/api/orders"', '')), [], out);
    assert.equal(out.includes('"/fleet/api/orders"'), false);
    assert.equal(out.match(/\/fleet\//g)!.length, 5);
  }
});
