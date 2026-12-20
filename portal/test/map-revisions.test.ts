import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { reviseEpicMapFromComments } from '../src/maps/revise.ts';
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
  const revisions = new MapRevisionStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => actor,
    sessions,
    comments,
    revisions,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, sessions, comments, revisions };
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

async function register(base: string) {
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
}

test('Archie revises the epic map from team comments and keeps the map proposed', () => {
  const data = JSON.parse(readFileSync(new URL('../../packages/map-design-system/examples/onboarding-maps/epic-40-engagement-loop.json', import.meta.url), 'utf8'));
  const revised = reviseEpicMapFromComments(data, [{
    id: 'c1',
    productId: 'widget-shop',
    mapId: 'epic-40-engagement-loop',
    revision: 1,
    target: { kind: 'demo', id: 'el-review' },
    author: 'pat.po',
    text: 'Show the comment on the demo itself.',
    createdAt: '2026-12-20T00:00:00.000Z',
    sentToArchie: false,
  }]);
  const next = revised.data as { version: number; approval: { state: string }; demos: Array<{ id: string; observable: string }> };
  assert.equal(next.version, 2);
  assert.equal(next.approval.state, 'proposed');
  assert.match(next.demos.find((d) => d.id === 'el-review')!.observable, /Show the comment on the demo itself/);
  assert.match(revised.summary.join(' '), /updated the observable/);
});

test('sending comments to Archie publishes a new revision and keeps earlier revisions', async () => {
  const { server, base } = await withPortal('pat.po');
  try {
    await register(base);
    const cookie = await signIn(base, 'pat.po');

    const first = await fetch(base + '/ui/products/widget-shop/maps/epic-40-engagement-loop', { headers: { cookie } });
    assert.equal(first.status, 200);
    const firstHtml = await first.text();
    assert.match(firstHtml, /Revision 1 of 1/);
    assert.match(firstHtml, /What changed/);
    assert.match(firstHtml, /Send comments to Archie/);
    assert.match(firstHtml, /Phase 1/);
    assert.doesNotMatch(firstHtml.replace(/<script[\s\S]*?<\/script>/g, ''), /\bLayer\b/);

    const empty = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/send-to-archie', { method: 'POST', headers: { cookie } });
    assert.equal(empty.status, 400);

    const demo = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/comments', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({
        target: { kind: 'demo', id: 'el-review' },
        text: 'Show the comment on the demo itself.',
      }),
    });
    assert.equal(demo.status, 201);

    const sent = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/send-to-archie', { method: 'POST', headers: { cookie } });
    assert.equal(sent.status, 201);
    const published = (await sent.json()) as { revision: number; summary: string[]; href: string };
    assert.equal(published.revision, 2);
    assert.ok(published.summary.length >= 1);
    assert.equal(published.href, '/ui/products/widget-shop/maps/epic-40-engagement-loop');

    const current = await fetch(base + '/ui/products/widget-shop/maps/epic-40-engagement-loop', { headers: { cookie } });
    const currentHtml = await current.text();
    assert.match(currentHtml, /Revision 2 of 2/);
    assert.match(currentHtml, /updated the observable/);
    assert.match(currentHtml, /Team asked: Show the comment on the demo itself/);
    assert.match(currentHtml, /href="\/ui\/products\/widget-shop\/maps\/epic-40-engagement-loop\/revisions\/1"/);
    assert.match(currentHtml, /preventScroll: true/);

    const earlier = await fetch(base + '/ui/products/widget-shop/maps/epic-40-engagement-loop/revisions/1', { headers: { cookie } });
    assert.equal(earlier.status, 200);
    const earlierHtml = await earlier.text();
    assert.match(earlierHtml, /Revision 1 of 2/);
    assert.match(earlierHtml, /You are viewing an earlier revision/);
    assert.doesNotMatch(earlierHtml, /Team asked: Show the comment on the demo itself/);
    assert.doesNotMatch(earlierHtml, /id="send-archie"/);
    assert.match(earlierHtml, /"readOnly":true/);

    const listed = (await (await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/revisions', { headers: { cookie } })).json()) as {
      current: number;
      revisions: Array<{ revision: number; summary: string[] }>;
    };
    assert.equal(listed.current, 2);
    assert.equal(listed.revisions.length, 2);
    assert.equal(listed.revisions[0]!.revision, 1);

    const oldComments = (await (await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/comments?revision=1', { headers: { cookie } })).json()) as {
      comments: Array<{ text: string }>;
    };
    assert.equal(oldComments.comments.length, 1);
    const stale = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/comments?revision=1', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ target: { kind: 'demo', id: 'el-review' }, text: 'Do not comment on an earlier revision.' }),
    });
    assert.equal(stale.status, 409);
    const newComments = (await (await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/comments', { headers: { cookie } })).json()) as {
      comments: unknown[];
    };
    assert.equal(newComments.comments.length, 0);
  } finally { server.close(); }
});

test('another team cannot send comments to Archie or read revisions', async () => {
  let actor = 'pat.po';
  const sessions = new MemorySessionStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => actor,
    sessions,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await register(base);
    const po = { cookie: await signIn(base, 'pat.po') };
    const other = { cookie: await signIn(base, 'other.pm') };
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
    await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/comments', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ target: { kind: 'demo', id: 'el-review' }, text: 'Keep this on the demo.' }),
    });
    actor = 'other.pm';
    const hidden = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/send-to-archie', { method: 'POST', headers: other });
    assert.equal(hidden.status, 404);
    const revisions = await fetch(base + '/api/products/widget-shop/maps/epic-40-engagement-loop/revisions', { headers: other });
    assert.equal(revisions.status, 404);
  } finally { server.close(); }
});

test('initiative maps still open the epic map and keep Phase headings', async () => {
  const { server, base } = await withPortal('pat.po');
  try {
    await register(base);
    const cookie = await signIn(base, 'pat.po');
    const initiative = await fetch(base + '/ui/products/widget-shop/maps/initiative-onboarding-planning', {
      headers: { cookie },
    });
    const html = await initiative.text();
    assert.match(html, /href="\/ui\/products\/widget-shop\/maps\/epic-40-engagement-loop"/);
    assert.match(html, /min-width: 1100px/);
    assert.match(html, /Phase 1/);
    assert.doesNotMatch(html, /class="phase-title">Layer /);
    assert.doesNotMatch(html, /Send comments to Archie/);
  } finally { server.close(); }
});
