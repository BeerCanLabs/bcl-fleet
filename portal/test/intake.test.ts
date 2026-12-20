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
import { GroomingWorkspace } from '../src/grooming/workspace.ts';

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

async function withPortal() {
  const sessions = new MemorySessionStore();
  const registry = new InMemoryProductRegistry();
  const grooming = new GroomingWorkspace();
  const intake = new ArchieIntakeStore();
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
    isAdmin: () => false,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, registry, grooming, intake };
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

test('unsigned product pages ask for sign-in', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const list = await fetch(base + '/ui/products');
    assert.equal(list.status, 401);
    assert.match(await list.text(), /Sign in/);
    const page = await fetch(base + '/ui/products/widget-shop');
    assert.equal(page.status, 401);
    const api = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prd: prdMd }),
    });
    assert.equal(api.status, 401);
  } finally { server.close(); }
});

test('a team member signs in, opens a registered product, pastes a PRD, and meets Archie', async () => {
  const { server, base, grooming } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    const headers = { cookie };

    const list = await fetch(base + '/ui/products', { headers });
    assert.equal(list.status, 200);
    const listHtml = await list.text();
    assert.match(listHtml, /Widget Shop/);
    assert.match(listHtml, /\/ui\/products\/widget-shop/);

    const product = await fetch(base + '/ui/products/widget-shop', { headers });
    assert.equal(product.status, 200);
    const productHtml = await product.text();
    assert.match(productHtml, /Paste a PRD/);
    assert.match(productHtml, /Submit PRD to Archie/);

    const submitted = await fetch(base + '/ui/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ prd: prdMd }),
      redirect: 'manual',
    });
    assert.equal(submitted.status, 303);
    const location = submitted.headers.get('location') ?? '';
    assert.match(location, /^\/ui\/products\/widget-shop\/archie\//);

    const sessionPage = await fetch(base + location, { headers });
    assert.equal(sessionPage.status, 200);
    const sessionHtml = await sessionPage.text();
    assert.match(sessionHtml, /Session with Archie/);
    assert.match(sessionHtml, /I(?:'|&#39;)m Archie/);
    assert.match(sessionHtml, /Customers can self-serve their orders/);
    assert.match(sessionHtml, /Success measure/);
    assert.match(sessionHtml, /Orders API/);
    assert.match(sessionHtml, /Out of scope/);
    assert.match(sessionHtml, /Order cancellation/);
    assert.doesNotMatch(sessionHtml, /kind: prd/);
    assert.doesNotMatch(sessionHtml, /template: prd-v1/);
    assert.match(sessionHtml, /Draft revision 1 is published/);
    assert.match(sessionHtml, /Open the draft epic map/);
    assert.match(sessionHtml, /Epic #1: Customers can self-serve their orders/);
    assert.doesNotMatch(sessionHtml, /Flow - your scrum master/);
    assert.doesNotMatch(sessionHtml, /Chat with Flow/);
    assert.doesNotMatch(sessionHtml, /\bRev\b/);
    assert.doesNotMatch(sessionHtml, /comment on/i);
    assert.doesNotMatch(sessionHtml, /Approve/);

    const sessionId = location.split('/').pop() ?? '';
    const api = await fetch(base + `/portal-api/products/widget-shop/archie/${sessionId}`, { headers });
    assert.equal(api.status, 200);
    const body = await api.json() as {
      session: { agent: string; participants: string[]; actor: string; prd: string };
      draft: { revision: number; status: string; publishedBy: string; epics: Array<{ title: string }> };
      history: Array<{ revision: number }>;
    };
    assert.equal(body.session.agent, 'archie');
    assert.deepEqual(body.session.participants, ['archie']);
    assert.equal(body.session.actor, 'pat.po');
    assert.match(body.session.prd, /Customers can self-serve their orders/);
    assert.equal(body.draft.revision, 1);
    assert.equal(body.draft.status, 'draft');
    assert.equal(body.draft.publishedBy, 'archie');
    assert.equal(body.draft.epics[0]?.title, 'Customers can self-serve their orders');
    assert.equal(body.history.length, 1);

    assert.throws(() => grooming.view('widget-shop', 'pat.po'), (err: unknown) => {
      assert.equal((err as { code?: string }).code, 'grooming_not_found');
      return true;
    });
  } finally { server.close(); }
});

test('JSON paste opens an Archie session and does not involve Flow or Rev', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'tl.lee');
    const opened = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: prdMd }),
    });
    assert.equal(opened.status, 201);
    const body = await opened.json() as {
      url: string;
      session: { agent: string; participants: string[]; messages: Array<{ from: string; text: string }> };
    };
    assert.equal(body.session.agent, 'archie');
    assert.deepEqual(body.session.participants, ['archie']);
    assert.equal(body.session.messages.some((m) => /Flow|Rev/.test(m.text) && m.from !== 'member'), false);
    assert.match(body.url, /\/archie\//);
    assert.match(body.session.messages.find((m) => m.from === 'archie')?.text ?? '', /Draft revision 1 is published/);
  } finally { server.close(); }
});

test('someone outside the product team cannot open the product or submit a PRD', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'other.pm');
    const page = await fetch(base + '/ui/products/widget-shop', { headers: { cookie } });
    assert.equal(page.status, 404);
    const api = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: prdMd }),
    });
    assert.equal(api.status, 404);
    const list = await (await fetch(base + '/portal-api/products', { headers: { cookie } })).json() as { products: unknown[] };
    assert.equal(list.products.length, 0);
  } finally { server.close(); }
});

test('an empty PRD or a secret-shaped PRD is refused', async () => {
  const { server, base } = await withPortal();
  try {
    await registerWidget(base);
    const cookie = await signIn(base, 'pat.po');
    const empty = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: '   ' }),
    });
    assert.equal(empty.status, 400);
    const secret = await fetch(base + '/portal-api/products/widget-shop/prd', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ prd: 'token ghp_' + 'A'.repeat(36) }),
    });
    assert.equal(secret.status, 400);
    const secretBody = await secret.text();
    assert.doesNotMatch(secretBody, /ghp_/);
  } finally { server.close(); }
});
