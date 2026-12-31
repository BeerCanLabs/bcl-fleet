// The two chats of the Product Portal (docs/archie-intent-map.md, section 12): a person tells Flo an idea and confirms her
// summary, and then talks with Archie about the draft map he drew from it. The factory is a stand-in.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FactorySignIn } from '../src/factory-signin.ts';
import { ArchieRevisionStore } from '../src/intake/archie-revisions.ts';
import { ArchieRunStore } from '../src/intake/archie-runs.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { floAnswer, IdeaChatStore } from '../src/intake/idea-chat.ts';
import { talkAnswer } from '../src/intake/map-talk.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { FileProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { MemorySessionStore } from '../src/session.ts';
import { factorySignIn, fakeFactory, type FactoryOpts } from './helpers/fake-factory.ts';
import { freePort } from './helpers/free-port.ts';
import { approvalOf, TeamsFactory } from './helpers/teams-factory.ts';
import { wokenWith } from './helpers/woken-with.ts';
import '../../fleet/test/no-lookup.ts';

const PAT = 'user:pat.po', SAM = 'user:sam.dev', EVE = 'user:eve.other';
const CHAT = '/portal-api/products/library/chat';
const IDEA = 'We need a page where members see their late books.';
const SUMMARY = { title: 'Show members their late books', who: 'Members', can: ['See the books they have late'], notIncluded: ['Fines', 'Staff pages'], doneWhen: ['A member sees their late books and due dates'] };
const WORDS = `# Show members their late books

Who it is for: Members

What they can do:
- See the books they have late

Not included:
- Fines
- Staff pages

Done when:
- A member sees their late books and due dates`;

const reply = (block: unknown) => ({ reply: `Done.\n\n\`\`\`json\n${JSON.stringify(block, null, 2)}\n\`\`\`\n` });
const epicMap = (title: string, change: (map: any) => void = () => {}) => {
  const map = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-18-grooming.json', import.meta.url), 'utf8'));
  map.epic.title = title;
  change(map);
  return map;
};

async function world(t: TestContext, opts: FactoryOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'portal-chat-'));
  const teams = new TeamsFactory();
  teams.approval = approvalOf();
  const settings: FactoryOpts = { teams, who: PAT, ...opts };
  const factory = await fakeFactory(settings);
  const clock = { now: Date.now() };
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const sessions = new MemorySessionStore();
  let server: ReturnType<typeof createPortal>;
  const stores = () => ({
    registry: new FileProductRegistry(dir), intake: new ArchieIntakeStore({ dataDir: dir }), drafts: new DraftStore({ dataDir: dir }), archieRuns: new ArchieRunStore({ dataDir: dir }),
    revisions: new MapRevisionStore({ dataDir: dir }), comments: new MapCommentStore({ dataDir: dir }), archieRevisions: new ArchieRevisionStore({ dataDir: dir }), locks: new MapLockStore({ dataDir: dir }),
    ideaChats: new IdeaChatStore({ dataDir: dir }),
  });
  const w = {
    dir, factory, teams, settings, clock, base, stores: stores(),
    async start() {
      w.stores = stores();
      server = createPortal({
        ...w.stores, configs: new InMemoryConfigStore(), sessions, apps: [], inspector: unconfiguredInspector, addonName: 'fleet', lostWorkDir: dir,
        actor: () => 'unused', isAdmin: () => false, factoryUrl: factory.url, factorySignIn: new FactorySignIn({ factoryUrl: factory.url, publicUrl: base }), runChecks: { intervalMs: 0, limits: {}, serviceToken: () => undefined, clock: { now: () => clock.now, after: () => () => {} } } as never,
      });
      await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    },
    async stop() { server.closeAllConnections(); await new Promise<void>((r) => { server.close(() => r()); }); await new Promise((r) => { setTimeout(r, 50); }); /* the client sees its connections closed */ },
    /** The portal is stopped and started again on the same data folder. */
    async restart() { await w.stop(); await w.start(); },
    async signIn(who: string) {
      settings.who = who;
      const cookie = await factorySignIn(base);
      settings.who = PAT;
      return cookie;
    },
    wakes: (agent: string) => factory.calls.filter((c) => c.method === 'POST' && c.path === `/api/v1/agents/acme-${agent}/wake`).map((c) => c.body as { teamId?: string; input: Record<string, any> }),
    data: (agent: string) => wokenWith(w.wakes(agent).at(-1)!.input),
    /** The agent woken last ends its run with this. */
    ends(state: string, result?: unknown) {
      const runId = [...factory.runs.keys()].at(-1)!;
      factory.runs.set(runId, { runId, state, ...(result === undefined ? {} : { result }) });
      return runId;
    },
    answers: (block: unknown) => w.ends('DONE', reply(block)),
    by: (cookie: string) => async (method: string, path: string, body?: unknown) => {
      const res = await fetch(base + path, { method, redirect: 'manual', headers: { cookie, 'cache-control': 'no-cache', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await res.text();
      return { status: res.status, text, body: (res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : {}) as Record<string, any> };
    },
  };
  await w.start();
  t.after(async () => { await w.stop(); factory.server.closeAllConnections(); factory.server.close(); rmSync(dir, { recursive: true, force: true }); });
  await w.stores.registry.register({ name: 'Library', repos: ['acme/library'], techLead: SAM, pm: PAT, owner: PAT }, 5);
  const pat = w.by(await w.signIn(PAT));
  return { ...w, w, pat, say: (message: string) => pat('POST', CHAT, { action: 'say', message }), look: async () => (await pat('GET', CHAT)).body };
}
type World = Awaited<ReturnType<typeof world>>;

/** Until the summary waits for a yes. */
async function toSummary(x: World) {
  await x.say(IDEA);
  x.w.answers({ chat: { question: 'Who should see it, members only or staff too?' } });
  assert.equal((await x.look()).step, 'person');
  await x.say('Members only.');
  x.w.answers({ chat: { summary: SUMMARY } });
  const view = await x.look();
  assert.equal(view.step, 'summary');
  return view;
}

/** Until Archie has drawn the map; the answer is the map's address below /maps. */
async function toMap(x: World) {
  await toSummary(x);
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  x.w.answers({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  const { archie } = await x.look();
  assert.equal(archie.maps.length, 1, archie.text);
  assert.equal(archie.maps[0].title, SUMMARY.title);
  return archie.maps[0].href.split('/').at(-1) as string;
}

test('Flo asks, the person confirms her summary, and only then Archie starts, with exactly that summary', async (t) => {
  const x = await world(t);
  assert.deepEqual([(await x.look()).step, (await x.look()).actions], ['start', ['say']]);
  const first = await x.say(IDEA);
  assert.deepEqual([first.status, first.body.step, first.body.actions], [200, 'flo', []]);
  const asked = x.w.data('flow');
  assert.deepEqual([asked.event, asked.chat, asked.summary, asked.project_id], [{ type: 'idea-chat', product: 'library' }, [{ from: 'person', text: IDEA }], undefined, undefined]);
  assert.deepEqual([x.w.wakes('flow')[0]!.input.project_id, x.w.wakes('flow')[0]!.input.keepReply, x.w.wakes('flow')[0]!.teamId], ['library', true, 'fleet-library']);
  assert.equal((await x.say('And another thing')).body.error, 'flo_is_answering');

  x.w.answers({ chat: { question: 'Who should see it, members only or staff too?' } });
  assert.deepEqual((await x.look()).messages.map((m: any) => m.text), [IDEA, 'Who should see it, members only or staff too?']);
  await x.say('Members only.');
  assert.equal(x.w.data('flow').chat.length, 3, 'she is given the whole conversation');
  x.w.answers({ chat: { summary: SUMMARY } });
  const view = await x.look();
  assert.deepEqual([view.step, view.actions, view.messages.at(-1).summary.summary, view.messages.at(-1).summary.version], ['summary', ['confirm', 'change', 'say', 'new'], SUMMARY, 1]);
  assert.equal(x.w.wakes('archie').length, 0, 'nothing goes to Archie before a yes');

  assert.equal((await x.pat('POST', CHAT, { action: 'confirm', version: 7 })).body.error, 'other_summary');
  assert.equal((await x.pat('POST', CHAT, { action: 'confirm' })).status, 409, 'an AI names the version it read');
  assert.equal(x.w.wakes('archie').length, 0);
  const yes = await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  assert.deepEqual([yes.status, yes.body.step, yes.body.archie.text], [200, 'archie', 'Archie is drawing your map. It will be on this page.']);
  assert.equal(x.w.wakes('archie').length, 1);
  assert.deepEqual([x.w.data('archie').event.type, x.w.data('archie').prd.text ?? x.w.data('archie').prd], ['prd-submitted', WORDS]);
  assert.equal((await x.pat('POST', CHAT, { action: 'confirm', version: 1 })).status, 409, 'a second press starts nothing');
  assert.equal(x.w.wakes('archie').length, 1);

  x.w.answers({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  const drawn = await x.look();
  assert.deepEqual([drawn.archie.maps[0].title, drawn.actions], [SUMMARY.title, ['new']]);
  const map = await x.pat('GET', drawn.archie.maps[0].href);
  assert.equal(map.status, 200);
  assert.match(map.text, /Show members their late books/);
});

test('the confirmed summary is kept with the product: which version, who and when, and the exact words Archie was given', async (t) => {
  const x = await world(t);
  x.clock.now = Date.parse('2027-01-04T10:00:00.000Z');
  await toSummary(x);
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  await x.w.restart();
  const kept = JSON.parse(readFileSync(join(x.dir, 'idea-chats.json'), 'utf8')).chats;
  assert.equal(kept.length, 1);
  assert.deepEqual([kept[0].productId, kept[0].teamId, kept[0].startedBy], ['library', 'fleet-library', PAT]);
  const [s] = kept[0].summaries;
  assert.deepEqual([s.version, s.confirmedBy, s.confirmedAt, s.givenToArchie, s.summary], [1, PAT, '2027-01-04T10:00:00.000Z', WORDS, SUMMARY]);
  assert.equal(x.w.stores.archieRuns.get(s.archieSession)!.productId, 'library');
  assert.equal(x.w.stores.intake.get(s.archieSession)!.prd, WORDS);
});

test('"Change it": Flo asks what to change and shows a new summary, and nothing goes to Archie until one is confirmed', async (t) => {
  const x = await world(t);
  await toSummary(x);
  const flowBefore = x.w.wakes('flow').length;
  const change = (await x.pat('POST', CHAT, { action: 'change' })).body;
  assert.deepEqual([change.step, change.messages.at(-1).text], ['person', 'What should I change?']);
  assert.equal(x.w.wakes('flow').length, flowBefore);
  assert.equal((await x.pat('POST', CHAT, { action: 'confirm', version: 1 })).status, 409, 'the old summary can not be confirmed now');
  await x.say('Show the due date too.');
  assert.deepEqual(x.w.data('flow').summary, SUMMARY, 'she knows what she wrote');
  const second = { ...SUMMARY, can: ['See the books they have late', 'See when each was due'] };
  x.w.answers({ chat: { summary: second } });
  const view = await x.look();
  assert.deepEqual([view.step, view.messages.at(-1).summary.version, view.messages.at(-1).summary.summary], ['summary', 2, second]);
  assert.equal(x.w.wakes('archie').length, 0);
  assert.equal((await x.pat('POST', CHAT, { action: 'confirm', version: 1 })).body.error, 'other_summary');
  await x.pat('POST', CHAT, { action: 'confirm', version: 2 });
  assert.match(x.w.stores.intake.listForProduct('library', PAT).at(-1)!.prd, /- See when each was due/);
  const kept = x.w.stores.ideaChats.current('library')!.summaries;
  assert.deepEqual(kept.map((k) => [k.version, Boolean(k.confirmedAt)]), [[1, false], [2, true]]);
});

test('the conversation survives a reload and a portal restart, also while Flo thinks, and an answer is kept once', async (t) => {
  const x = await world(t);
  await x.say(IDEA);
  await x.w.restart();
  assert.deepEqual([(await x.look()).step, (await x.look()).messages.length], ['flo', 1]);
  x.w.answers({ chat: { question: 'Who is it for?' } });
  await Promise.all([x.look(), x.look(), x.look()]);
  await x.w.restart();
  assert.deepEqual((await x.look()).messages.map((m: any) => [m.from, m.text]), [['person', IDEA], ['flo', 'Who is it for?']]);
  assert.equal(x.w.wakes('flow').length, 1);
});

test('only the product\'s team reads and uses the chat and the talk; every member of it does', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const sam = x.w.by(await x.w.signIn(SAM)), eve = x.w.by(await x.w.signIn(EVE));
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  assert.equal((await sam('GET', CHAT)).body.messages.length, 5);
  assert.equal((await sam('GET', TALK)).status, 200);
  const wakes = x.factory.calls.length;
  for (const path of [CHAT, TALK]) for (const [method, body] of [['GET', undefined], ['POST', { action: 'say', message: 'hello' }]] as const) {
    const res = await eve(method, path, body);
    assert.ok([403, 404].includes(res.status), `${method} ${path}: ${res.status}`);
    assert.doesNotMatch(res.text, /late books|archie-talk/);
    assert.ok([401, 302, 303].includes((await x.w.by('')(method, path, body)).status), `signed out: ${method} ${path}`);
  }
  assert.ok([403, 404].includes((await eve('GET', '/ui/products/library/chat')).status));
  assert.equal(x.factory.calls.filter((c) => c.method === 'POST').length, x.factory.calls.slice(0, wakes).filter((c) => c.method === 'POST').length, 'nobody was woken');
});

test('a run that fails, cannot be read or is lost shows a plain message, and "Try again" asks the same again', async (t) => {
  const x = await world(t);
  await x.say(IDEA);
  for (const [end, says] of [
    [() => x.w.ends('FAILED'), /^Flo could not answer this time\. Flo's run ended without an answer\. Press/], [() => x.w.answers({ something: 'else' }), /Flo's answer could not be read/],
    [() => { x.factory.runs.delete([...x.factory.runs.keys()].at(-1)!); }, /got lost/],
  ] as const) {
    end();
    let view = await x.look();
    if (String(says).includes('lost')) {
      assert.equal(view.step, 'flo', 'one missing answer is not yet a lost run');
      const chat = x.w.stores.ideaChats.current('library')!;
      chat.run!.watch!.missingSince = new Date(Date.now() - 61_000).toISOString();
      x.w.stores.ideaChats.put(chat);
      view = await x.look();
    }
    assert.deepEqual([view.step, view.actions], ['failed', ['retry', 'say', 'new']], view.problem);
    assert.match(view.problem, says);
    assert.match(view.problem, /Press "Try again"/);
    const before = x.w.wakes('flow').length;
    assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.step, 'flo');
    assert.equal(x.w.wakes('flow').length, before + 1);
    assert.deepEqual(x.w.data('flow').chat, [{ from: 'person', text: IDEA }]);
  }
  x.w.answers({ chat: { question: 'Who is it for?' } });
  assert.equal((await x.look()).step, 'person');
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.error, 'nothing_to_retry');
});

test('a portal that stopped before it could ask, and a factory that refuses, lose no message', async (t) => {
  const x = await world(t, { wakeStatus: 503 });
  const refused = await x.say(IDEA);
  assert.deepEqual([refused.status, refused.body.step, refused.body.messages.length], [200, 'failed', 1]);
  x.w.settings.wakeStatus = 202;
  const chat = x.w.stores.ideaChats.current('library')!;
  x.w.stores.ideaChats.put({ ...chat, run: undefined, asked: undefined });
  await x.w.restart();
  assert.match((await x.look()).problem, /has not got your last message yet/);
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.step, 'flo');
});

test('when Archie fails, the confirmed summary is kept and "Try again" gives him the same one', async (t) => {
  const x = await world(t);
  await toSummary(x);
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  x.w.ends('FAILED');
  const view = await x.look();
  assert.deepEqual([view.step, view.actions], ['archie', ['retry', 'new']]);
  assert.match(view.archie.text, /Your summary is kept\. Press "Try again"\./);
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.archie.state, 'running');
  assert.equal(x.w.wakes('archie').length, 2);
  assert.deepEqual(x.w.stores.intake.listForProduct('library', PAT).map((s) => s.prd), [WORDS, WORDS]);
});

test('a new idea starts a chat of its own and the old one is kept; empty, long and secret messages are refused', async (t) => {
  const x = await world(t);
  await toMap(x);
  assert.equal((await x.say('More')).body.error, 'already_confirmed');
  const fresh = await x.pat('POST', CHAT, { action: 'new', message: 'Members renew a book.' });
  assert.deepEqual([fresh.body.step, fresh.body.messages.length], ['flo', 1]);
  assert.equal(x.w.stores.ideaChats.list('library').length, 2);
  x.w.answers({ chat: { summary: { ...SUMMARY, title: 'Renew a book' } } });
  assert.equal((await x.look()).messages.at(-1).summary.version, 2, 'versions count on over the product\'s chats');
  for (const [message, error] of [['  ', 'message_required'], ['x'.repeat(4001), 'message_too_long'], [`the key is ${'ghp_'}${'a1B2'.repeat(9)}`, 'secret_rejected']]) {
    assert.equal((await x.say(message!)).body.error, error);
  }
  assert.equal((await x.pat('POST', CHAT, { action: 'approve' })).status, 400);
  assert.equal((await x.look()).messages.length, 2);
});

test('uploading a PRD works as before, beside the chat', async (t) => {
  const x = await world(t);
  const page = await x.pat('GET', '/ui/products/library');
  assert.match(page.text, /id="idea-chat"/);
  assert.match(page.text, /name="prd"/);
  const prd = '# Late books\n\nMembers want to see their late books.';
  const cookie = await x.w.signIn(PAT);
  const res = await fetch(`${x.w.base}/ui/products/library/prd`, { method: 'POST', redirect: 'manual', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ prd }) });
  assert.equal(res.status, 303);
  assert.equal(x.w.data('archie').prd.text ?? x.w.data('archie').prd, prd);
  assert.equal(x.w.wakes('flow').length, 0);
  assert.equal((await x.look()).step, 'start');
});

test('a question to Archie gets an answer in the talk and makes no new map; a change makes a new revision and a line on what changed', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const TALK = `/api/products/library/maps/${mapId}/talk`, PAGE = `/ui/products/library/maps/${mapId}`;
  assert.match((await x.pat('GET', PAGE)).text, /id="archie-talk"[^>]*data-step="ready"/);
  const asked = await x.pat('POST', TALK, { action: 'say', message: 'Why is this a separate step?' });
  assert.deepEqual([asked.status, asked.body.step, asked.body.note], [200, 'archie', 'Archie is reading your message. His answer comes here by itself.']);
  const woken = x.w.data('archie');
  assert.deepEqual([woken.event, woken.map.id, woken.map.revision, woken.map.data.epic.title, woken.chat], [{ type: 'map-chat', product: 'library', map: mapId, revision: 1 }, mapId, 1, SUMMARY.title, [{ from: 'person', text: 'Why is this a separate step?' }]]);
  const wake = x.w.wakes('archie').at(-1)!;
  assert.deepEqual([wake.teamId, wake.input.project_id, wake.input.keepReply], ['fleet-library', 'library', true]);
  assert.equal((await x.pat('POST', TALK, { action: 'say', message: 'Hello?' })).body.error, 'revision_in_progress');

  x.w.answers({ answer: 'Each step can be shown on its own.' });
  const answered = (await x.pat('GET', TALK)).body;
  assert.deepEqual([answered.step, answered.revision, answered.messages.map((m: any) => [m.from, m.text, m.revision])], ['ready', 1, [['person', 'Why is this a separate step?', undefined], ['archie', 'Each step can be shown on its own.', undefined]]]);
  assert.equal(x.w.stores.revisions.stored('library', mapId).length, 1);

  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  assert.equal(x.w.data('archie').chat.length, 3);
  x.w.answers({ answer: 'I left out the staff page.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title, (m) => { m.version = 2; m.demos[0].observable = 'Members only.'; })] } });
  const changed = (await x.pat('GET', TALK)).body;
  assert.deepEqual([changed.revision, changed.messages.at(-1).text, changed.messages.at(-1).revision, changed.messages.at(-1).href, changed.teamId], [2, 'I left out the staff page.', 2, PAGE, 'fleet-library']);
  const stored = x.w.stores.revisions.stored('library', mapId);
  assert.deepEqual([stored.length, (stored[1]!.data as any).demos[0].observable, stored[1]!.publishedBy], [2, 'Members only.', 'archie']);
  assert.match((await x.pat('GET', PAGE)).text, /I left out the staff page\. \(user:pat\.po asked Archie on this page/);

  await x.w.restart();
  assert.equal((await x.pat('GET', TALK)).body.messages.length, 4, 'the talk is kept');
});

test('Archie\'s same map again is an answer, not a new revision; a map that can not be used changes nothing and can be tried again', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  await x.pat('POST', TALK, { action: 'say', message: 'Is it ready?' });
  x.w.answers({ answer: 'Yes.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  assert.deepEqual([(await x.pat('GET', TALK)).body.revision, (await x.pat('GET', TALK)).body.messages.at(-1).text], [1, 'Yes.']);

  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  for (const [end, says] of [[() => x.w.answers({ answer: 'Done.', intentMap: { initiative: null, epics: [{ kind: 'nonsense' }] } }), /could not be used/], [() => x.w.ends('FAILED'), /Press "Try again"/], [() => x.w.ends('DONE', { reply: 'I did it.' }), /Press "Try again"/]] as const) {
    end();
    const failed = (await x.pat('GET', TALK)).body;
    assert.deepEqual([failed.step, failed.actions, failed.revision], ['failed', ['say', 'retry'], 1]);
    assert.match(failed.note, says);
    assert.doesNotMatch(failed.note, /unchanged.*unchanged|undefined|\.\./);
    const again = (await x.pat('POST', TALK, { action: 'retry' })).body;
    assert.deepEqual([again.step, again.messages.length], ['archie', 3], 'the message is not there twice');
    assert.equal(x.w.data('archie').chat.at(-1).text, 'Leave out the staff page.');
  }
  x.w.answers({ answer: 'It is out.' });
  assert.equal((await x.pat('GET', TALK)).body.step, 'ready');
});

test('an approved map takes no message, comments not yet sent go with the changed map, and the two ways to Archie do not cross', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const MAP = `/api/products/library/maps/${mapId}`, TALK = `${MAP}/talk`;
  const demo = epicMap('x').demos[0].id;
  assert.equal((await x.pat('POST', `${MAP}/comments`, { target: { kind: 'demo', id: demo }, text: 'Which books?' })).status, 201);
  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 409);
  x.w.answers({ answer: 'It is out.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title, (m) => { m.version = 2; m.demos[0].observable = 'Members only.'; })] } });
  assert.equal((await x.pat('GET', TALK)).body.revision, 2);
  const open = (await x.pat('GET', `${MAP}/comments?revision=2`)).body.comments;
  assert.deepEqual(open.map((c: any) => [c.text, Boolean(c.sentToArchie)]), [['Which books?', false]]);
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 202, 'and it can be sent');
  assert.match((await x.pat('GET', TALK)).body.note, /revising this map from the comments/);
  assert.equal((await x.pat('POST', TALK, { action: 'say', message: 'And?' })).body.error, 'revision_in_progress');
  x.w.ends('FAILED');
  await x.pat('GET', TALK);

  x.w.stores.locks.lock({ productId: 'library', mapId, revision: 2, approvedBy: PAT, role: 'product_owner', lockedAt: '', flow: { runId: 'run-go', state: 'succeeded', progress: '', startedBy: PAT } });
  const wakes = x.w.wakes('archie').length;
  const closed = await x.pat('POST', TALK, { action: 'say', message: 'Change it.' });
  assert.deepEqual([closed.status, closed.body.error, closed.body.talk.step, closed.body.talk.actions], [409, 'map_locked', 'closed', []]);
  assert.equal(x.w.wakes('archie').length, wakes);
  assert.equal((await x.pat('GET', '/api/products/library/maps/epic-999/talk')).status, 404);
});

test('what the agents write is read strictly: the last block counts, half a summary is none, and no secret is kept', () => {
  assert.deepEqual(floAnswer({ reply: `${reply({ chat: { question: 'Old?' } }).reply}${reply({ chat: { question: ' New? ' } }).reply}` }), { question: 'New?' });
  assert.equal(floAnswer(reply({ chat: { summary: { ...SUMMARY, doneWhen: [] } } })), null);
  assert.equal(floAnswer(reply({ chat: { question: `Use ${'ghp_'}${'a1B2'.repeat(9)}?` } })), null);
  assert.equal(floAnswer({ reply: 'Who is it for?' }), null);
  assert.deepEqual(talkAnswer(reply({ answer: ' Yes. ' })), { answer: 'Yes.', withMap: false });
  assert.equal(talkAnswer(reply({ answer: ' ' })), null);
});
