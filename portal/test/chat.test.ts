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
  assert.equal((await x.pat('POST', CHAT, { action: 'change', version: 7 })).body.error, 'other_summary', 'a summary that nobody read is not answered');
  const change = (await x.pat('POST', CHAT, { action: 'change', version: 1 })).body;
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
  assert.equal((await x.pat('POST', TALK, { action: 'dance' })).status, 400, 'an action that does not exist is that, whatever Archie is doing');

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

test('what is left says that Archie is correcting the map, reads his result, and has the title it has then', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x), TALK = `/api/products/library/maps/${mapId}/talk`;
  const left = async () => (await x.pat('GET', '/api/products/library/enablement')).body.steps.find((s: any) => s.id === 'approve-map');
  await x.pat('POST', TALK, { action: 'say', message: 'Name the repo.' });
  x.w.answers({ answer: 'Done.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title, (m) => { m.version = 2; m.epic.repo = 'acme/elsewhere'; })] } });
  const wrong = await left();
  assert.deepEqual([wrong.state === 'working', wrong.call.path, wrong.title], [false, TALK, `Have Archie correct the intent map: ${SUMMARY.title} (#18)`], 'read here, without the map\'s page');

  // The correction is sent as the list says, and is not offered again while he is at it.
  assert.equal((await x.pat('POST', wrong.call.path, wrong.call.body)).status, 200);
  const wakes = x.w.wakes('archie').length;
  const busy = await left();
  assert.deepEqual([busy.state, busy.call, busy.waitSeconds], ['working', undefined, 60]);
  assert.match(busy.why, /Archie is working on a message about this map\..*Do not send it again/);
  assert.equal(x.w.wakes('archie').length, wakes);
  assert.match((await x.pat('GET', '/ui/products/library')).text, /Archie is working on a message about this map/);

  x.w.answers({ answer: 'It names your repo now.', intentMap: { initiative: null, epics: [epicMap('Tell members about late books', (m) => { m.version = 3; m.epic.repo = 'acme/library'; })] } });
  const now = await left();
  assert.deepEqual([now.title, now.call.path, now.call.body.revision], ['Approve the intent map: Tell members about late books (#18)', `/api/products/library/maps/${mapId}/approve`, 3]);
  const [map] = (await x.pat('GET', '/api/products/library/maps')).body.maps.filter((m: any) => m.id === mapId);
  assert.deepEqual([map.title, map.revision], ['Tell members about late books (#18)', 3]);
  assert.equal((await x.pat('GET', `/api/products/library/maps/${mapId}`)).body.title, 'Tell members about late books (#18)');
  const index = (await x.pat('GET', '/ui/products/library/maps')).text;
  assert.ok(index.includes('Tell members about late books') && !index.includes(SUMMARY.title));
  assert.equal((await x.look()).archie.maps[0].title, 'Tell members about late books');

  // One that failed leaves the map to the team again, and a start nobody confirmed does not, until the portal stops looking for it.
  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  assert.equal((await left()).state, busy.state);
  x.w.ends('FAILED');
  assert.equal((await left()).call.body.revision, 3);
  x.factory.agents.down = true;
  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  x.factory.agents.down = false;
  assert.match((await left()).why, /has not said yet whether Archie started/);
  x.w.clock.now += 16 * 60_000;
  assert.equal((await left()).call.body.revision, 3);
});

test('Archie\'s same map again is an answer, not a new revision; a map that can not be used changes nothing and can be tried again', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  await x.pat('POST', TALK, { action: 'say', message: 'Is it ready?' });
  x.w.answers({ answer: 'Yes.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  assert.deepEqual([(await x.pat('GET', TALK)).body.revision, (await x.pat('GET', TALK)).body.messages.at(-1).text], [1, 'Yes.']);

  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  for (const [end, says] of [[() => x.w.answers({ answer: 'Done.', intentMap: { initiative: null, epics: [{ kind: 'nonsense' }] } }), /could not be used/], [() => x.w.ends('FAILED'), /Press "Try again"/], [() => x.w.answers({ something: 'else' }), /Press "Try again"/]] as const) {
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
  assert.deepEqual(floAnswer({ reply: ' Who is it for? ' }), { question: 'Who is it for?' }, 'plain words are a question');
  for (const damaged of ['```json\n{"chat": {"summary"', '{"chat": {', 'So "chat": {"question": "Who']) assert.equal(floAnswer({ reply: damaged }), null, damaged);
  assert.deepEqual(talkAnswer(reply({ answer: ' Yes. ' })), { answer: 'Yes.' });
  assert.deepEqual(talkAnswer({ reply: 'It is one step.' }), { answer: 'It is one step.' });
  const map = { intentMap: { epics: [] } };
  assert.deepEqual(talkAnswer({ reply: reply(map).reply + reply({ answer: 'Done.' }).reply }), { answer: 'Done.', map });
  assert.deepEqual(talkAnswer(reply(map)), { answer: 'Here is the changed map.', map });
  assert.equal(talkAnswer(reply({ answer: ' ' })), null);
});

/** A comment on the map's first demo, ready to be sent. */
const comment = (x: World, mapId: string, text = 'Which books?') => x.pat('POST', `/api/products/library/maps/${mapId}/comments`, { target: { kind: 'demo', id: epicMap('x').demos[0].id }, text });
const changedMap = (says = 'Members only.') => ({ initiative: null, epics: [epicMap(SUMMARY.title, (m) => { m.version = 2; m.demos[0].observable = says; })] });

test('one run of Archie at a time on a map, also when an older message is sent again', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const MAP = `/api/products/library/maps/${mapId}`, TALK = `${MAP}/talk`;
  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  x.w.ends('FAILED');
  assert.equal((await x.pat('GET', TALK)).body.step, 'failed');
  await comment(x, mapId);
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 202);
  x.w.ends('FAILED');
  assert.equal((await x.pat('GET', TALK)).body.step, 'failed');
  assert.equal((await x.pat('POST', TALK, { action: 'retry' })).body.step, 'archie');
  const wakes = x.w.wakes('archie').length;
  assert.equal((await comment(x, mapId, 'And?')).status, 409);
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).body.error, 'revision_in_progress');
  assert.equal((await x.pat('POST', TALK, { action: 'retry' })).status, 409);
  assert.equal(x.w.wakes('archie').length, wakes);
});

test('a map beside his words is used from whichever block it is in, and when the map did not change the portal says so', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  const tell = async (answer: unknown) => {
    await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
    x.w.ends('DONE', answer);
    const view = (await x.pat('GET', TALK)).body;
    assert.equal(view.step, 'ready', view.note);
    return [view.revision, view.messages.at(-1).text, view.messages.at(-1).outcome];
  };
  const NOT = 'This answer did not change the map.';
  assert.deepEqual(await tell(reply({ answer: 'Done.' })), [1, 'Done.', NOT]);
  assert.deepEqual(await tell(reply({ answer: 'Done.', intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } })), [1, 'Done.', NOT], 'the same map again');
  assert.deepEqual(await tell(reply({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } })), [1, 'Archie sent the map again, without a word about it.', NOT], 'the same map without words is not called a changed one');
  assert.deepEqual(await tell({ reply: 'I left it out.' }), [1, 'I left it out.', NOT], 'plain words are an answer, never a map');
  assert.deepEqual(await tell({ reply: reply({ intentMap: changedMap() }).reply + reply({ answer: 'It is out.' }).reply }), [2, 'It is out.', undefined]);
});

test('a run that is stuck or out of budget says why and holds up neither chat nor the comments; what it brings later is not used', async (t) => {
  const x = await world(t);
  await x.say(IDEA);
  x.w.ends('BLOCKED_BUDGET_EXCEEDED');
  let view = await x.look();
  assert.deepEqual([view.step, view.actions], ['failed', ['retry', 'say', 'new']]);
  assert.match(view.problem, /^Flo has no budget left in the factory.*Press "Try again"/);
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.step, 'flo');
  const chat = x.w.stores.ideaChats.current('library')!;
  x.w.stores.ideaChats.put({ ...chat, run: { ...chat.run!, state: 'stuck', progress: 'Flo\'s run run-2 has been WORKING in the factory since noon.', watch: { ...chat.run!.watch!, factoryState: 'WORKING' } } });
  view = await x.look();
  assert.match(view.problem, /has been WORKING in the factory since noon\. Press "Try again"/);
  assert.equal((await x.say('Members only.')).body.step, 'flo', 'and one can go on');
  x.w.answers({ chat: { summary: SUMMARY } });
  await x.look();
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  const first = x.w.ends('BLOCKED_BUDGET_EXCEEDED');
  view = await x.look();
  assert.deepEqual([view.step, view.actions], ['archie', ['retry', 'new']]);
  assert.match(view.archie.text, /^Archie has no budget left.*Your summary is kept/);
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.archie.state, 'running');
  const map = reply({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  x.factory.runs.set(first, { runId: first, state: 'DONE', result: map });
  x.w.ends('DONE', map);
  const mapId = (await x.look()).archie.maps[0].href.split('/').at(-1);
  assert.equal(x.w.stores.drafts.history('library').length, 1, 'only one of the two drew the map');

  const MAP = `/api/products/library/maps/${mapId}`, TALK = `${MAP}/talk`;
  await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' });
  const slow = x.w.ends('BLOCKED_BUDGET_EXCEEDED');
  view = (await x.pat('GET', TALK)).body;
  assert.deepEqual([view.step, view.actions], ['failed', ['say', 'retry']]);
  assert.match(view.note, /^Archie has no budget left/);
  assert.equal((await comment(x, mapId)).status, 201);
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 202);
  x.factory.runs.set(slow, { runId: slow, state: 'DONE', result: reply({ answer: 'Late.', intentMap: changedMap('Late.') }) });
  assert.equal((await x.pat('GET', TALK)).body.revision, 1);
  x.w.ends('BLOCKED_BUDGET_EXCEEDED');
  view = (await x.pat('GET', TALK)).body;
  assert.match(view.note, /^Archie|You can send/);
  assert.ok(view.actions.includes('say'));
  assert.equal((await comment(x, mapId, 'And this?')).status, 201, 'comments go on too');
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).status, 202);
});

test('while it is not known whether Archie started, "Try again" is the same start, and its map comes to the chat', async (t) => {
  const x = await world(t);
  await toSummary(x);
  x.factory.agents.down = true;
  const asked = await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  assert.deepEqual([asked.body.archie.state, asked.body.actions], ['unknown', ['retry', 'new']]);
  assert.doesNotMatch(asked.body.archie.text, /submit the PRD/);
  x.factory.agents.down = false;
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.archie.state, 'unknown');
  assert.equal(x.w.wakes('archie').length, 0, 'no second start');
  assert.deepEqual([x.w.stores.intake.listForProduct('library', PAT).length, x.w.stores.archieRuns.listForProduct('library').length], [1, 1]);
  x.factory.agents.list = [{ runId: 'run-late', state: 'WORKING', input: { startKey: x.factory.agents.key } }];
  x.factory.runs.set('run-late', { runId: 'run-late', state: 'DONE', result: reply({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } }) });
  await x.look();
  assert.equal((await x.look()).archie.maps.length, 1);
  assert.equal(x.w.wakes('archie').length, 0);
});

test('what is sent to Archie is the map as it is after his last answer was read', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const MAP = `/api/products/library/maps/${mapId}`;
  await comment(x, mapId);
  await x.pat('POST', `${MAP}/talk`, { action: 'say', message: 'Leave out the staff page.' });
  x.w.answers({ answer: 'It is out.', intentMap: changedMap() });
  const sent = await x.pat('POST', `${MAP}/send-to-archie`);
  assert.deepEqual([sent.status, sent.body.revision], [202, 2]);
  assert.deepEqual([x.w.data('archie').map.revision, x.w.data('archie').map.data.demos[0].observable, x.w.data('archie').comments.length], [2, 'Members only.', 1]);
});

test('a long chat goes on: the agents get the summary or the map with the latest messages, and the page says so', async (t) => {
  const x = await world(t);
  await x.say(IDEA);
  x.w.answers({ chat: { question: 'Who is it for?' } });
  await x.look();
  const chat = x.w.stores.ideaChats.current('library')!;
  chat.messages.push(...Array.from({ length: 80 }, (_, i) => ({ from: i % 2 ? 'flo' as const : 'person' as const, text: `${i} ${'"so" '.repeat(780)}`, at: chat.startedAt })));
  x.w.stores.ideaChats.put({ ...chat, asked: chat.messages.length });
  assert.match((await x.look()).note, /^This chat is long\. Flo may no longer read all of it/);
  const said = await x.say('Members only.');
  assert.equal(said.body.step, 'flo', said.body.problem);
  const given = x.w.data('flow');
  assert.ok(x.w.wakes('flow').at(-1)!.input.message.length <= 200_000);
  assert.deepEqual([given.chat[0].text, given.chat.at(-1).text, given.chat.length + given.leftOut], [IDEA, 'Members only.', 83]);
  x.w.ends('FAILED');
  assert.equal((await x.look()).step, 'failed');
  assert.equal((await x.pat('POST', CHAT, { action: 'retry' })).body.step, 'flo');
  x.w.answers({ chat: { summary: SUMMARY } });
  await x.look();
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  x.w.answers({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } });
  const mapId = (await x.look()).archie.maps[0].href.split('/').at(-1);
  for (let i = 0; i < 30; i++) {
    const at = new Date(Date.now() - 60_000 + i).toISOString();
    x.w.stores.archieRevisions.put({ id: `t${i}`, productId: 'library', mapId, said: `${i} ${'"so" '.repeat(390)}`, answer: '"so" '.repeat(790), fromRevision: 1, sentBy: PAT, commentIds: [], archieAgentId: 'acme-archie', runId: `run-t${i}`, state: 'succeeded', progress: '', sentAt: at, updatedAt: at });
  }
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  assert.match((await x.pat('GET', TALK)).body.note, /^This talk is long.*may no longer read all of the talk/);
  const talk = (await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' })).body;
  assert.equal(talk.step, 'archie', talk.note);
  assert.equal(x.w.data('archie').chat.at(-1).text, 'Leave out the staff page.');
  assert.ok(x.w.data('archie').leftOut > 0);
  assert.equal(x.w.data('archie').summary, WORDS, 'he knows what was confirmed before he drew the map');
});

test('Flo\'s plain words are a question; the same new idea twice is one chat and one run', async (t) => {
  const x = await world(t);
  await x.say(IDEA);
  x.w.ends('DONE', { reply: 'Who should see it: members or staff?' });
  assert.deepEqual([(await x.look()).step, (await x.look()).messages.at(-1).text], ['person', 'Who should see it: members or staff?']);
  const wakes = x.w.wakes('flow').length;
  const both = await Promise.all([1, 2].map(() => x.pat('POST', CHAT, { action: 'new', message: 'Members renew a book.' })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([x.w.wakes('flow').length, x.w.stores.ideaChats.list('library').length], [wakes + 1, 2]);
  x.w.answers({ chat: { question: 'Who is it for?' } });
  await x.look();
  x.factory.agents.down = true;
  for (let i = 0; i < 2; i++) await x.pat('POST', CHAT, { action: 'new', message: 'A quiet room.' });
  assert.equal(x.w.stores.ideaChats.list('library').length, 3, 'also while it is not known whether she started');
});

test('one missing answer about Archie\'s run in the talk is not yet a lost run', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const TALK = `/api/products/library/maps/${mapId}/talk`;
  await x.pat('POST', TALK, { action: 'say', message: 'Why?' });
  const runId = [...x.factory.runs.keys()].at(-1)!, run = x.factory.runs.get(runId)!;
  x.factory.runs.delete(runId);
  assert.equal((await x.pat('GET', TALK)).body.step, 'archie');
  x.factory.runs.set(runId, run);
  assert.equal((await x.pat('GET', TALK)).body.step, 'archie');
  x.factory.runs.delete(runId);
  await x.pat('GET', TALK);
  const record = x.w.stores.archieRevisions.talk('library', mapId).at(-1)!;
  x.w.stores.archieRevisions.put({ ...record, watch: { ...record.watch!, missingSince: new Date(Date.now() - 61_000).toISOString() } });
  const lost = (await x.pat('GET', TALK)).body;
  assert.deepEqual([lost.step, lost.actions], ['failed', ['say', 'retry']]);
  assert.match(lost.note, /got lost/);
});

test('while a message\'s start of Archie is not confirmed, only "Try again" is offered and accepted, so no second Archie wakes', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const MAP = `/api/products/library/maps/${mapId}`, TALK = `${MAP}/talk`, PAGE = `/ui/products/library/maps/${mapId}`;
  await comment(x, mapId);
  const wakes = x.w.wakes('archie').length;
  x.factory.agents.down = true;
  const asked = (await x.pat('POST', TALK, { action: 'say', message: 'Leave out the staff page.' })).body;
  x.factory.agents.down = false;
  assert.deepEqual([asked.step, asked.actions], ['failed', ['retry']]);
  assert.match(asked.note, /only "Try again"/);
  assert.equal((await x.pat('POST', TALK, { action: 'say', message: 'Another.' })).body.error, 'start_unconfirmed');
  const sent = await x.pat('POST', `${MAP}/send-to-archie`);
  assert.deepEqual([sent.status, sent.body.error], [409, 'start_unconfirmed']);
  assert.doesNotMatch((await x.pat('GET', PAGE)).text, /<button type="button" id="send-archie">/);
  const again = (await x.pat('POST', TALK, { action: 'retry' })).body;
  assert.deepEqual([again.step, again.actions, again.messages.length], ['failed', ['retry'], 1]);
  assert.equal(x.w.wakes('archie').length, wakes, 'no second start');
  x.w.clock.now += 16 * 60_000;
  assert.deepEqual((await x.pat('GET', TALK)).body.actions, ['say', 'retry'], 'after 15 minutes one goes on');
});

test('while the start on sent comments is not confirmed, "Try again" sends the same comments as the same start', async (t) => {
  const x = await world(t);
  const mapId = await toMap(x);
  const MAP = `/api/products/library/maps/${mapId}`, TALK = `${MAP}/talk`, PAGE = `/ui/products/library/maps/${mapId}`;
  await comment(x, mapId);
  const wakes = x.w.wakes('archie').length;
  x.factory.agents.down = true;
  assert.equal((await x.pat('POST', `${MAP}/send-to-archie`)).body.archieRevision.state, 'unknown');
  x.factory.agents.down = false;
  const view = (await x.pat('GET', TALK)).body;
  assert.deepEqual([view.step, view.actions], ['failed', []]);
  assert.match(view.note, /press "Try again" by the comments/);
  assert.equal((await x.pat('POST', TALK, { action: 'say', message: 'And?' })).body.error, 'start_unconfirmed');
  const page = (await x.pat('GET', PAGE)).text;
  assert.match(page, /<button type="button" id="send-archie">Try again</);
  assert.match(page, /nothing new goes to him for now/);
  await comment(x, mapId, 'A second one.');
  const again = await x.pat('POST', `${MAP}/send-to-archie`);
  assert.deepEqual([again.status, again.body.archieRevision.state], [202, 'unknown']);
  assert.equal(x.w.wakes('archie').length, wakes, 'no second start, also with a new comment');
  assert.equal(x.w.stores.archieRevisions.listForMap('library', mapId).length, 1);
});

test('a held-up Archie run is left when a new idea is started, so its map does not come later', async (t) => {
  const x = await world(t);
  await toSummary(x);
  await x.pat('POST', CHAT, { action: 'confirm', version: 1 });
  const slow = x.w.ends('BLOCKED_BUDGET_EXCEEDED');
  assert.deepEqual((await x.look()).actions, ['retry', 'new']);
  await x.pat('POST', CHAT, { action: 'new', message: 'Members renew a book.' });
  x.factory.runs.set(slow, { runId: slow, state: 'DONE', result: reply({ intentMap: { initiative: null, epics: [epicMap(SUMMARY.title)] } }) });
  await x.pat('GET', '/ui/products/library/maps');
  assert.equal(x.w.stores.archieRuns.listForProduct('library')[0]!.state, 'failed');
  assert.equal(x.w.stores.drafts.history('library').length, 0);
});
