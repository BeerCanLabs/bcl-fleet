import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { draftsWithOwnMaps } from './fixtures/own-maps.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { FileConfigStore } from '../src/config/store.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderMapHtml } from '../../packages/map-design-system/src/render.ts';
import { readFileSync } from 'node:fs';

async function signInForTeam(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  return { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
}


const team = [
  { id: 'pat.po', role: 'product_owner' },
  { id: 'tl.lee', role: 'tech_lead' },
  { id: 'dee.design', role: 'design' },
];

async function withPortal(actor = 'pat.po') {
  const sessions = new MemorySessionStore();
  const comments = new MapCommentStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    drafts: draftsWithOwnMaps('widget-shop'),
    actor: () => actor,
    sessions,
    comments,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, sessions };
}

async function signIn(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  const cookie = res.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] ?? '';
}

test('epic map pages can show slice and dependency details in the sidebar', () => {
  const data = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-40-engagement-loop.json', import.meta.url), 'utf8'));
  const html = renderMapHtml(data);
  assert.match(html, /id="detail-slice-review"/);
  assert.match(html, /id="detail-dep-el-intake-el-review"/);
  assert.match(html, /class="hit"/);
  assert.match(html, /data-lane="review"/);
  assert.match(html, /Select a demo to read it in the sidebar/);
  assert.match(html, /preventScroll: true/);
  assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/g, ''), /\bLayer\b/);
});

test('initiative maps keep Phase headings, wide layout, and epic links', () => {
  const data = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/initiative-onboarding-planning.json', import.meta.url), 'utf8'));
  const html = renderMapHtml(data, undefined, {
    epicHrefs: { 'engagement-loop': '/ui/products/widget-shop/maps/epic-40-engagement-loop' },
  });
  assert.match(html, /Phase 1/);
  assert.match(html, /min-width: 1100px/);
  assert.match(html, /href="\/ui\/products\/widget-shop\/maps\/epic-40-engagement-loop"/);
  assert.match(html, /Select an epic to open its epic map/);
  assert.doesNotMatch(html, /class="phase-title">Layer /);
});

test('a team member can comment on a demo and a dependency; comments stay anchored', async () => {
  const { server, base } = await withPortal('pat.po');
  try {
    const cookie = await signIn(base, 'pat.po');
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    assert.equal(reg.status, 201);

    const demo = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({
        target: { kind: 'demo', id: 'el-review' },
        text: 'The review demo should show the comment on the demo itself.',
      }),
    });
    assert.equal(demo.status, 201);
    const demoComment = (await demo.json()) as { target: { kind: string; id: string }; author: string };
    assert.equal(demoComment.target.kind, 'demo');
    assert.equal(demoComment.target.id, 'el-review');
    assert.equal(demoComment.author, 'pat.po');

    const dep = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({
        target: { kind: 'dependency', id: 'el-intake->el-review' },
        text: 'This arrow should stay labeled as the draft map handoff.',
      }),
    });
    assert.equal(dep.status, 201);

    const listed = (await (await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', { headers: { cookie } })).json()) as {
      comments: Array<{ target: { kind: string; id: string }; text: string }>;
    };
    assert.equal(listed.comments.length, 2);
    assert.ok(listed.comments.some((c) => c.target.kind === 'demo' && c.target.id === 'el-review'));
    assert.ok(listed.comments.some((c) => c.target.kind === 'dependency' && c.target.id === 'el-intake->el-review'));
  } finally { server.close(); }
});

test('any team member can comment on an epic or a slice; another team cannot read them', async () => {
  let actor = 'dee.design';
  const sessions = new MemorySessionStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    drafts: draftsWithOwnMaps('widget-shop'),
    actor: () => actor,
    sessions,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'other.pm'),
      body: JSON.stringify({
        name: 'Other Shop',
        repos: ['example-org/other-shop'],
        techLead: 'other.tl',
        pm: 'other.pm',
        team: [{ id: 'other.pm', role: 'product_owner' }],
      }),
    });

    const dee = { cookie: await signIn(base, 'dee.design') };
    const slice = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: dee,
      body: JSON.stringify({ target: { kind: 'slice', id: 'review' }, text: 'This slice is the review loop.' }),
    });
    assert.equal(slice.status, 201);

    const epic = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: dee,
      body: JSON.stringify({
        target: { kind: 'epic', id: 'bcl-fleet-40-engagement-loop' },
        text: 'The engagement loop epic is ready for team review.',
      }),
    });
    assert.equal(epic.status, 201);

    actor = 'other.pm';
    const hidden = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', { headers: { cookie: await signIn(base, 'other.pm') } });
    assert.equal(hidden.status, 404);
    const leak = await hidden.text();
    assert.doesNotMatch(leak, /review loop/);
  } finally { server.close(); }
});

test('portal serves the interactive epic map to a signed-in team member', async () => {
  const { server, base } = await withPortal('pat.po');
  try {
    await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    const cookie = await signIn(base, 'pat.po');
    const page = await fetch(base + '/ui/products/widget-shop/maps/epic-40', {
      headers: { cookie },
    });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /Review the interactive epic map/);
    assert.match(html, /map-comments/);
    assert.match(html, /\/api\/products\/widget-shop\/maps\/epic-40\/comments/);
    assert.match(html, /Comment on this epic/);
    assert.match(html, /<section id="detail-panel" class="detail-panel"/, 'the skill\'s own side panel');
    for (const target of ['epic:bcl-fleet-40-engagement-loop', 'demo:el-review', 'slice:review', 'dependency:el-intake-&gt;el-review'])
      assert.ok(html.includes(`<option value="${target}"`), `${target} can be commented on`);

    const initiative = await fetch(base + '/ui/products/widget-shop/maps/initiative', {
      headers: { cookie },
    });
    const initHtml = await initiative.text();
    assert.match(initHtml, /href="\/ui\/products\/widget-shop\/maps\/epic-40"/);
    assert.match(initHtml, /class="epic-map-svg" data-kind="initiative-map"/);
    assert.match(initHtml, />Layer 1</, 'the skill\'s heading');
  } finally { server.close(); }
});

test('registering a product works when the portal uses the file config store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-maps-'));
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(dir),
    apps: [],
    inspector: unconfiguredInspector,
    drafts: draftsWithOwnMaps('widget-shop'),
    actor: () => 'pat.po',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    assert.equal(reg.status, 201, await reg.text());
  } finally { server.close(); }
});
