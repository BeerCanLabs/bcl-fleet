import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { GroomingWorkspace } from '../src/grooming/workspace.ts';
import { validateMap } from '../../packages/map-design-system/src/validate.ts';

async function signInForTeam(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  return { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
}


const prdMd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const multiMd = readFileSync(new URL('../../process/templates/examples/prd-multi.example.md', import.meta.url), 'utf8');

function visible(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, '');
}

async function withPortal() {
  const sessions = new MemorySessionStore();
  const registry = new InMemoryProductRegistry();
  const grooming = new GroomingWorkspace();
  const intake = new ArchieIntakeStore();
  const drafts = new DraftStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    adminSettings: new InMemoryAdminSettingsStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    sessions,
    grooming,
    intake,
    drafts,
    isAdmin: () => false,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, registry, grooming, intake, drafts };
}

async function signIn(base: string, principal: string, returnTo = '/ui/products') {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return cookie;
}

async function registerWidget(base: string) {
  const res = await fetch(base + '/api/products', {
    method: 'POST',
    headers: await signInForTeam(base, 'pat.po'),
    body: JSON.stringify({
      name: 'Widget Shop',
      repos: ['example-org/widget-shop'],
      techLead: 'tl.lee',
      pm: 'pat.po',
      team: [
        { id: 'pat.po', role: 'product_owner' },
        { id: 'tl.lee', role: 'tech_lead' },
      ],
    }),
  });
  assert.equal(res.status, 201);
}

async function submitPrd(base: string, cookie: string, prd: string) {
  const opened = await fetch(base + '/portal-api/products/widget-shop/prd', {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ prd }),
  });
  return opened;
}

test('after a PRD is submitted Archie publishes draft epics and an epic map with revision history', async () => {
  const { server, base, drafts, grooming } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    const opened = await submitPrd(base, cookie, prdMd);
    assert.equal(opened.status, 201);
    const body = await opened.json() as {
      draft: {
        revision: number;
        status: string;
        publishedBy: string;
        initiative: unknown;
        epics: Array<{ number: number; title: string }>;
        maps: Array<{ epicNumber: number; json: { kind: string; approval: { state: string } } }>;
      };
      history: number[];
      session: { participants: string[] };
    };
    assert.deepEqual(body.session.participants, ['archie']);
    assert.equal(body.draft.revision, 1);
    assert.equal(body.draft.status, 'draft');
    assert.equal(body.draft.publishedBy, 'archie');
    assert.equal(body.draft.initiative, null);
    assert.equal(body.draft.epics.length, 1);
    assert.equal(body.draft.maps.length, 1);
    assert.equal(body.draft.maps[0]?.json.kind, 'epic-map');
    assert.equal(body.draft.maps[0]?.json.approval.state, 'draft');
    assert.equal(validateMap(body.draft.maps[0]?.json).ok, true);
    assert.deepEqual(body.history, [1]);
    assert.equal(drafts.history('widget-shop').length, 1);

    const current = await fetch(base + '/portal-api/products/widget-shop/drafts', { headers: { cookie } });
    assert.equal(current.status, 200);
    const listed = await current.json() as { draft: { revision: number }; history: Array<{ revision: number }> };
    assert.equal(listed.draft.revision, 1);
    assert.equal(listed.history[0]?.revision, 1);

    const stored = await fetch(base + '/portal-api/products/widget-shop/drafts/1', { headers: { cookie } });
    assert.equal(stored.status, 200);

    assert.throws(() => grooming.view('widget-shop', 'pat.po'), (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'grooming_not_found');
      return true;
    });
  } finally { server.close(); }
});

test('the draft epic map is rendered with the map design system', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    assert.equal((await submitPrd(base, cookie, prdMd)).status, 201);

    const page = await fetch(base + '/ui/products/widget-shop/drafts', { headers: { cookie } });
    assert.equal(page.status, 200);
    const draftHtml = await page.text();
    assert.match(draftHtml, /Draft epics and map/);
    assert.match(draftHtml, /Revision 1/);
    assert.match(draftHtml, /Open the draft epic map/);
    assert.doesNotMatch(draftHtml, /\bRev\b/);
    assert.doesNotMatch(draftHtml, /Approve/);
    assert.doesNotMatch(draftHtml, /Leave a comment/);

    const map = await fetch(base + '/ui/products/widget-shop/drafts/maps/epic-1', { headers: { cookie } });
    assert.equal(map.status, 200);
    const html = await map.text();
    assert.match(html, /data-design-system=/);
    assert.match(html, /id="detail-panel"/);
    assert.match(html, /position: sticky/);
    assert.match(html, /Select a demo to read it in the sidebar/);
    assert.match(html, /preventScroll: true/);
    assert.match(html, /Phase 1/);
    assert.match(html, /Phase 2/);
    assert.match(html, /Orders API/);
    assert.match(html, /Order history page: after Orders API/);
    assert.doesNotMatch(html, /starts after api is demonstrated/);
    assert.doesNotMatch(visible(html), /\bLayer\b/);
    // #94 adds comment styles to every map page; a draft map without comment wiring shows no comment controls.
    assert.doesNotMatch(html, /id="comment-epic"|class="epic-comment"|id="map-comments"/);
    assert.doesNotMatch(visible(html), /\bRev\b/);
  } finally { server.close(); }
});

test('a multi-outcome PRD publishes an initiative map whose epic click opens that epic map', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'tl.lee');
    const opened = await submitPrd(base, cookie, multiMd);
    assert.equal(opened.status, 201);
    const body = await opened.json() as {
      draft: { initiative: { kind: string; epics: Array<{ id: string; number: number; epic_map: string }> } | null; maps: unknown[] };
    };
    assert.equal(body.draft.initiative?.kind, 'initiative-map');
    assert.equal(body.draft.maps.length, 2);
    assert.equal(validateMap(body.draft.initiative).ok, true);

    const initiative = await fetch(base + '/ui/products/widget-shop/drafts/maps/initiative', { headers: { cookie } });
    assert.equal(initiative.status, 200);
    const html = await initiative.text();
    assert.match(html, /min-width: 1100px/);
    assert.match(html, /Select an epic to open its epic map/);
    assert.match(html, /href="\/ui\/products\/widget-shop\/drafts\/maps\/epic-1"/);
    assert.match(html, /href="\/ui\/products\/widget-shop\/drafts\/maps\/epic-4"/);
    assert.match(html, /Phase 1/);
    assert.doesNotMatch(visible(html), /\bLayer\b/);
    assert.match(html, /id="detail-panel"/);

    const epic = await fetch(base + '/ui/products/widget-shop/drafts/maps/epic-1', { headers: { cookie } });
    assert.equal(epic.status, 200);
    const epicHtml = await epic.text();
    assert.match(epicHtml, /href="\/ui\/products\/widget-shop\/drafts\/maps\/initiative"/);
    assert.match(epicHtml, /Self-serve orders and saved addresses/);
  } finally { server.close(); }
});

test('another product team member can read the published draft, and a second submit stores revision 2', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const owner = await signIn(base, 'pat.po');
    assert.equal((await submitPrd(base, owner, prdMd)).status, 201);

    const teammate = await signIn(base, 'tl.lee');
    const seen = await fetch(base + '/ui/products/widget-shop/drafts/maps/epic-1', { headers: { cookie: teammate } });
    assert.equal(seen.status, 200);
    const product = await fetch(base + '/ui/products/widget-shop', { headers: { cookie: teammate } });
    assert.match(await product.text(), /Open the draft epics and map/);

    const second = await submitPrd(base, owner, prdMd);
    assert.equal(second.status, 201);
    const body = await second.json() as { draft: { revision: number }; history: number[] };
    assert.equal(body.draft.revision, 2);
    assert.deepEqual(body.history, [1, 2]);

    const first = await fetch(base + '/portal-api/products/widget-shop/drafts/1', { headers: { cookie: owner } });
    assert.equal(first.status, 200);
    const firstBody = await first.json() as { draft: { revision: number; status: string } };
    assert.equal(firstBody.draft.revision, 1);
    assert.equal(firstBody.draft.status, 'draft');
  } finally { server.close(); }
});

test('an unstructured PRD is refused and no draft is stored', async () => {
  const { server, base, drafts } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    const opened = await submitPrd(base, cookie, 'Please build a shop.');
    assert.equal(opened.status, 400);
    assert.equal(drafts.current('widget-shop'), null);
  } finally { server.close(); }
});

test('someone outside the product team cannot read the draft map', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    assert.equal((await submitPrd(base, cookie, prdMd)).status, 201);
    const outsider = await signIn(base, 'other.pm');
    const page = await fetch(base + '/ui/products/widget-shop/drafts/maps/epic-1', { headers: { cookie: outsider } });
    assert.equal(page.status, 404);
    const api = await fetch(base + '/portal-api/products/widget-shop/drafts', { headers: { cookie: outsider } });
    assert.equal(api.status, 404);
  } finally { server.close(); }
});
