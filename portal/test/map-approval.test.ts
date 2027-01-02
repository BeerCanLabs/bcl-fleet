import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { publishOwnMaps } from './fixtures/own-maps.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { MapCommentStore } from '../src/maps/comments.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { holdsDecisionAuthority } from '../src/approval/authority.ts';
import { ArchieIntakeStore } from '../src/intake/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';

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

const prdMd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');

async function withPortal() {
  const sessions = new MemorySessionStore();
  const comments = new MapCommentStore();
  const revisions = new MapRevisionStore();
  const locks = new MapLockStore();
  const configs = new InMemoryConfigStore();
  const intake = new ArchieIntakeStore();
  const drafts = publishOwnMaps(new DraftStore(), 'widget-shop');
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    sessions,
    comments,
    revisions,
    locks,
    intake,
    drafts,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, sessions, comments, revisions, locks, configs, drafts };
}

async function signIn(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/products' }),
    redirect: 'manual',
  });
  const cookie = res.headers.get('set-cookie') ?? '';
  return cookie.split(';')[0] ?? '';
}

async function register(base: string, members = team) {
  const reg = await fetch(base + '/api/products', {
    method: 'POST',
    headers: await signInForTeam(base, 'pat.po'),
    body: JSON.stringify({
      name: 'Widget Shop',
      repos: ['example-org/widget-shop'],
      techLead: 'tl.lee',
      pm: 'pat.po',
      team: members,
    }),
  });
  assert.equal(reg.status, 201);
}

test('decision authority comes from the roster role and the product approval rule', () => {
  assert.equal(holdsDecisionAuthority(team, 'dee.design', ['product_owner']).allowed, false);
  assert.equal(holdsDecisionAuthority(team, 'pat.po', ['product_owner']).allowed, true);
  assert.equal(holdsDecisionAuthority(team, 'tl.lee', ['tech_lead']).allowed, true);
  assert.equal(holdsDecisionAuthority(team, 'pat.po', ['release_signer']).allowed, false);
  assert.equal(holdsDecisionAuthority([{ id: 'sam.sign', role: 'release_signer' }], 'sam.sign', ['release_signer']).allowed, true);
});

test('a member without decision authority is refused, and an authorized role locks the agreed revision and waits for the owner to tell Flo to go', async () => {
  const { server, base, locks } = await withPortal();
  try {
    await register(base);
    const owner = await signIn(base, 'pat.po');
    const designer = await signIn(base, 'dee.design');

    const first = await fetch(base + '/ui/products/widget-shop/maps/epic-40', { headers: { cookie: owner } });
    assert.equal(first.status, 200);
    const firstHtml = await first.text();
    assert.match(firstHtml, /Approve and start building<\/button> <span class="hint">Revision 1</);
    assert.match(firstHtml, /Phase 1/);
    assert.doesNotMatch(firstHtml.replace(/<script[\s\S]*?<\/script>/g, ''), /\bLayer\b/);

    const comment = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: { cookie: owner },
      body: JSON.stringify({ target: { kind: 'demo', id: 'el-review' }, text: 'Show the agreed revision in the sidebar.' }),
    });
    assert.equal(comment.status, 201);
    const sent = await fetch(base + '/api/products/widget-shop/maps/epic-40/send-to-archie', {
      method: 'POST',
      headers: { cookie: owner },
    });
    assert.equal(sent.status, 201);
    assert.equal(((await sent.json()) as { revision: number }).revision, 2);

    const refused = await fetch(base + '/api/products/widget-shop/maps/epic-40/approve', {
      method: 'POST',
      headers: { cookie: designer, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 2 }),
    });
    assert.equal(refused.status, 403);
    const refusedBody = (await refused.json()) as { error: string; errors: string[] };
    assert.equal(refusedBody.error, 'approval_refused');
    assert.match(refusedBody.errors.join(' '), /does not hold decision authority/);
    assert.equal(locks.get('widget-shop', 'epic-40'), null);

    const stale = await fetch(base + '/api/products/widget-shop/maps/epic-40/approve', {
      method: 'POST',
      headers: { cookie: owner, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(stale.status, 409);

    const approved = await fetch(base + '/api/products/widget-shop/maps/epic-40/approve', {
      method: 'POST',
      headers: { cookie: owner, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 2 }),
    });
    assert.equal(approved.status, 201);
    const body = (await approved.json()) as {
      locked: boolean;
      revision: number;
      approvedBy: string;
      role: string;
      flow: { runId: string; state: string; progress: string; result?: string };
    };
    assert.equal(body.locked, true);
    assert.equal(body.revision, 2);
    assert.equal(body.approvedBy, 'pat.po');
    assert.equal(body.role, 'product_owner');
    // Approval locks the map and waits. Flo starts only when the owner tells Flo to go (docs/flow-handoff.md).
    assert.equal(body.flow.state, 'queued');
    assert.equal(body.flow.runId, '');
    assert.match(body.flow.progress, /Tell Flo to go/);

    const lockedPage = await fetch(base + '/ui/products/widget-shop/maps/epic-40', { headers: { cookie: owner } });
    const lockedHtml = await lockedPage.text();
    assert.match(lockedHtml, /locked at revision 2/);
    assert.match(lockedHtml, /id="flow-go"/);
    assert.doesNotMatch(lockedHtml, /id="approve-map"/);
    assert.doesNotMatch(lockedHtml, /id="send-archie"/);
    assert.doesNotMatch(lockedHtml, /id="comment-epic"/);
    assert.match(lockedHtml, /on the map, or choose it here, to read its comments\./, 'a locked map shows its comments and takes no new one');
    assert.match(lockedHtml, /href="\/ui\/products\/widget-shop\/maps\/epic-40\/revisions\/1"/);

    const go = await fetch(base + '/api/products/widget-shop/maps/epic-40/go', {
      method: 'POST',
      headers: { cookie: owner, 'content-type': 'application/json' },
    });
    assert.equal(go.status, 200);
    const goBody = (await go.json()) as { flow: { state: string; progress: string; result?: string } };
    assert.equal(goBody.flow.state, 'succeeded');
    assert.match(goBody.flow.progress, /Local stand-in: Flo has taken over/);
    assert.match(goBody.flow.result ?? '', /revision 2/);
    const afterGo = await fetch(base + '/ui/products/widget-shop/maps/epic-40', { headers: { cookie: owner } });
    const afterGoHtml = await afterGo.text();
    assert.match(afterGoHtml, /Local stand-in: Flo has taken over the approved epic map/);
    assert.doesNotMatch(afterGoHtml, /id="flow-go"/);

    const earlier = await fetch(base + '/ui/products/widget-shop/maps/epic-40/revisions/1', { headers: { cookie: owner } });
    assert.equal(earlier.status, 200);
    assert.match(await earlier.text(), /Revision 1 of 2/);

    const lockedComment = await fetch(base + '/api/products/widget-shop/maps/epic-40/comments', {
      method: 'POST',
      headers: { cookie: owner },
      body: JSON.stringify({ target: { kind: 'demo', id: 'el-review' }, text: 'Do not change a locked map.' }),
    });
    assert.equal(lockedComment.status, 409);
  } finally { server.close(); }
});

test('approval uses the product approval rule rather than a hardcoded role name', async () => {
  const { server, base, configs } = await withPortal();
  try {
    await register(base, [
      { id: 'sam.sign', role: 'release_signer' },
      { id: 'pat.po', role: 'product_owner' },
    ]);
    await configs.put('widget-shop', { approval_rule: { roles: ['release_signer'] } }, 'tester');
    const signer = await signIn(base, 'sam.sign');
    const owner = await signIn(base, 'pat.po');

    const refused = await fetch(base + '/api/products/widget-shop/maps/epic-40/approve', {
      method: 'POST',
      headers: { cookie: owner, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(refused.status, 403);

    const approved = await fetch(base + '/api/products/widget-shop/maps/epic-40/approve', {
      method: 'POST',
      headers: { cookie: signer, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(approved.status, 201);
    const body = (await approved.json()) as { role: string; locked: boolean };
    assert.equal(body.role, 'release_signer');
    assert.equal(body.locked, true);
  } finally { server.close(); }
});

test('PRD intake still opens Archie, keeps the formatted PRD, and draft maps can be approved', async () => {
  const { server, base } = await withPortal();
  try {
    await register(base);
    const cookie = await signIn(base, 'pat.po');
    const opened = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: prdMd }),
    });
    assert.equal(opened.status, 201);
    const published = (await opened.json()) as { url: string; session: { id: string } };
    const sessionPage = await fetch(base + published.url, { headers: { cookie } });
    const sessionHtml = await sessionPage.text();
    assert.match(sessionHtml, /Customers can self-serve their orders/);
    assert.doesNotMatch(sessionHtml, /kind: prd/);
    assert.match(sessionHtml, /Review, comment, and approve the maps/);
    assert.match(sessionHtml, /kind|Customers can self-serve|Orders API/);

    const draftMap = await fetch(base + '/ui/products/widget-shop/drafts/maps/epic-1', { headers: { cookie } });
    assert.equal(draftMap.status, 200);
    assert.match(await draftMap.text(), /Phase 1/);

    const review = await fetch(base + '/ui/products/widget-shop/maps/epic-1', { headers: { cookie } });
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    assert.match(reviewHtml, /Approve and start building<\/button> <span class="hint">Revision 1</);
    assert.match(reviewHtml, /Send comments to Archie/);

    const approved = await fetch(base + '/api/products/widget-shop/maps/epic-1/approve', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    });
    assert.equal(approved.status, 201);
    const locked = await fetch(base + '/ui/products/widget-shop/maps/epic-1', { headers: { cookie } });
    assert.match(await locked.text(), /Tell Flo to go/);
  } finally { server.close(); }
});
