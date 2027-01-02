// Guided fleet setup and product setup in Flo's chat (#103, docs/guided-setup.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { FileAdminSettingsStore, InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { FileKnownPeopleStore } from '../src/setup/known-people.ts';
import { fleetReadiness, setupChoices } from '../src/setup/guided.ts';
import { EMPTY_SETTINGS, fillSettings } from '../src/admin/schema.ts';

async function withPortal(opts: { admin?: boolean; registry?: InMemoryProductRegistry; settings?: InMemoryAdminSettingsStore; people?: FileKnownPeopleStore } = {}) {
  const registry = opts.registry ?? new InMemoryProductRegistry();
  const settings = opts.settings ?? new InMemoryAdminSettingsStore();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    adminSettings: settings,
    knownPeople: opts.people,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => opts.admin ?? true,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return { server, base, registry, settings };
}

async function signIn(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  return res.headers.get('set-cookie')!.split(';')[0]!;
}

const complete = {
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: 'devspace' },
  new_product: {
    github_org: 'acme', repo_name_rule: 'app-{scope_id}', repo_visibility: 'private', repo_template: '', base_branch: 'main',
    required_checks: ['test'], backlog_tool: 'github', board_title_rule: '{name} board',
    board_columns: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], board_template_project: '', jira_project_key_rule: '',
  },
  draft: { answer: 'already-adopted', drafting_table: 'acme/drafting-table' },
};

test('the setup chat has no free-text answer box and offers structured answers only', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:pat');
    const html = await (await fetch(base + '/ui/setup', { headers: { cookie } })).text();
    assert.doesNotMatch(html, /Type your answer here/);
    assert.doesNotMatch(html, /id="flow-input"/);
    assert.match(html, /id="flow-answers"/);
    assert.match(html, /id="fleet-card"/);
    const js = await (await fetch(base + '/ui/flow-client.js')).text();
    assert.doesNotMatch(js, /Azure/);
    assert.doesNotMatch(js, /Another login/);
  } finally { server.close(); }
});

test('fleet setup shows only the fleet checklist; product onboarding is its own screen', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    const fleet = await fetch(base + '/ui/setup', { headers: { cookie }, redirect: 'manual' });
    assert.equal(fleet.status, 200, 'a fleet admin lands on fleet setup');
    const fleetHtml = await fleet.text();
    assert.match(fleetHtml, /data-mode="fleet"/);
    assert.match(fleetHtml, /<h1>Set up the fleet<\/h1>/);
    assert.match(fleetHtml, /For the fleet admin\./);
    assert.match(fleetHtml, /id="fleet-card"/);
    assert.doesNotMatch(fleetHtml, /data-check=|Your project|Your product|Project type/, 'no product checklist on fleet setup');

    const product = await fetch(base + '/ui/setup/product', { headers: { cookie }, redirect: 'manual' });
    assert.equal(product.status, 200, 'a fleet admin can open product onboarding too');
    const productHtml = await product.text();
    assert.match(productHtml, /<h1>New product<\/h1>/);
    assert.equal(productHtml.match(/<form id="new-product"/g)!.length, 1, 'one form for the product');
    assert.match(productHtml, /<button type="submit" id="create">Create product<\/button>/);
    assert.match(productHtml, /You are the tech lead and the product manager\./);
    assert.match(productHtml, /You can add this later\./);
    assert.doesNotMatch(productHtml, /id="fleet-card"|data-fleet=|data-check=/, 'no checklist on the page');
    assert.doesNotMatch(productHtml, /[Pp]roject/);

    // The chat stays for the questions about a product's repo or cloud.
    const chat = await (await fetch(base + '/ui/setup/product?repo=widget-shop', { headers: { cookie } })).text();
    assert.match(chat, /data-mode="product"/);
    assert.match(chat, /<a class="switch" href="\/ui\/setup">Back to fleet setup<\/a>/);

    // Old and product-naming addresses lead to product onboarding.
    const reg = await fetch(base + '/ui/register', { headers: { cookie }, redirect: 'manual' });
    assert.equal(reg.headers.get('location'), '/ui/setup/product');
    const regQuery = await fetch(base + '/ui/register?name=Widget%20Shop&scope_id=widget-shop', { headers: { cookie }, redirect: 'manual' });
    assert.equal(regQuery.status, 303);
    assert.equal(regQuery.headers.get('location'), '/ui/setup/product?name=Widget%20Shop&scope_id=widget-shop', 'the query is kept');
    const named = await fetch(base + '/ui/setup?name=Widget%20Shop', { headers: { cookie }, redirect: 'manual' });
    assert.equal(named.status, 303);
    assert.equal(named.headers.get('location'), '/ui/setup/product?name=Widget+Shop');
    assert.equal((await fetch(base + '/ui/setup/product')).status, 401, 'product onboarding needs sign-in');
  } finally { server.close(); }
});

test('signed out, setup addresses that name a product return to the same address, query included, after sign-in', async () => {
  const { server, base } = await withPortal();
  try {
    for (const path of ['/ui/setup?name=Widget%20Shop', '/ui/setup/product?name=Widget%20Shop', '/ui/register?name=Widget%20Shop']) {
      const res = await fetch(base + path, { redirect: 'manual' });
      assert.equal(res.status, 401, path);
      const page = await res.text();
      assert.ok(page.includes('name="returnTo" value="' + path + '"'), path);
    }
    // Signing in with that returnTo lands on product onboarding with the product named.
    const login = await fetch(base + '/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ principal: 'user:admin', returnTo: '/ui/setup/product?name=Widget%20Shop' }), redirect: 'manual',
    });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/ui/setup/product?name=Widget%20Shop');
  } finally { server.close(); }
});

test('GET /api/fleet needs a signed-in session', async () => {
  const { server, base } = await withPortal({ admin: false });
  try {
    const anon = await fetch(base + '/api/fleet');
    assert.equal(anon.status, 401);
    assert.doesNotMatch(await anon.text(), /Flo|Archie|Cody/, 'no agent names without sign-in');
    const cookie = await signIn(base, 'user:member');
    const ok = await fetch(base + '/api/fleet', { headers: { cookie } });
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray(((await ok.json()) as { agents: unknown[] }).agents));
  } finally { server.close(); }
});

test('a signed-in person who is not a fleet admin goes straight to product onboarding', async () => {
  const { server, base } = await withPortal({ admin: false });
  try {
    const cookie = await signIn(base, 'user:member');
    for (const path of ['/ui/setup', '/ui/setup?fleet=1']) {
      const res = await fetch(base + path, { headers: { cookie }, redirect: 'manual' });
      assert.equal(res.status, 303, path);
      assert.equal(res.headers.get('location'), '/ui/setup/product', path);
    }
    const page = await (await fetch(base + '/ui/setup/product', { headers: { cookie } })).text();
    assert.match(page, /<h1>New product<\/h1>/);
    assert.doesNotMatch(page, /Back to fleet setup|id="fleet-card"/);
  } finally { server.close(); }
});

test('unsigned guided setup calls are rejected', async () => {
  const { server, base } = await withPortal();
  try {
    assert.equal((await fetch(base + '/portal-api/guided-setup')).status, 401);
    assert.equal((await fetch(base + '/portal-api/fleet-settings')).status, 401);
    assert.equal((await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', body: JSON.stringify(complete) })).status, 401);
    assert.equal((await fetch(base + '/ui/admin/settings', { redirect: 'manual' })).status, 401);
  } finally { server.close(); }
});

test('a signed-in person the admin check rejects cannot read or change fleet configuration', async () => {
  const { server, base, settings } = await withPortal({ admin: false });
  try {
    const cookie = await signIn(base, 'user:member');
    const ctx = await (await fetch(base + '/portal-api/guided-setup', { headers: { cookie } })).json() as Record<string, unknown>;
    assert.equal(ctx.isAdmin, false);
    assert.equal(ctx.settings, undefined, 'fleet settings are not sent to a non-admin');
    assert.equal(ctx.readiness, undefined);
    assert.equal((await fetch(base + '/portal-api/fleet-settings', { headers: { cookie } })).status, 403);
    assert.equal((await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(complete) })).status, 403);
    assert.equal((await fetch(base + '/ui/admin/settings', { headers: { cookie }, redirect: 'manual' })).status, 403);
    assert.equal((await settings.get()).company_name, '');
  } finally { server.close(); }
});

test('a fleet admin saves fleet configuration, including the DRAFT answer, from the chat', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    const put = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(complete) });
    assert.equal(put.status, 200);
    const body = await put.json() as { settings: typeof complete; readiness: { id: string; state: string }[] };
    assert.equal(body.settings.company_name, 'Acme');
    assert.deepEqual(body.settings.draft, { answer: 'already-adopted', drafting_table: 'acme/drafting-table' });
    const state = Object.fromEntries(body.readiness.map((r) => [r.id, r.state]));
    // Who may create product repos and whether Thanos may deploy are still to be answered, so the configuration is not done.
    assert.equal(state['fleet-config'], 'missing');
    assert.match((body.readiness.find((r) => r.id === 'fleet-config') as unknown as { detail: string }).detail, /^Missing: Who may create product repos \(until it is answered, only fleet admins may\), Let Thanos create and deploy \(until it is answered, Thanos creates and deploys nothing\)\.$/);
    assert.equal(state.draft, 'done');
    const draftItem = body.readiness.find((r) => r.id === 'draft') as unknown as { label: string; detail: string };
    assert.equal(draftItem.label, 'DRAFT drafting table');
    assert.equal(draftItem.detail, 'Drafting table: acme/drafting-table. DRAFT is installed there.');
    assert.doesNotMatch(JSON.stringify(body.readiness), /Answered: No DRAFT|No DRAFT/);
    assert.equal(state.agents, 'not-checked');
    assert.equal(state.finley, 'not-checked');
    assert.equal(state['github-apps'], 'not-configured');
    // Thanos and Tessa come from the real checks (#108, #111): no product is registered, and Tessa's setup has not run.
    assert.equal(state.thanos, 'not-configured');
    assert.equal(state.tessa, 'not-set-up');

    // An older settings client that leaves out the DRAFT answer does not erase it.
    const { draft, ...withoutDraft } = complete;
    const put2 = await fetch(base + '/api/admin/settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...withoutDraft, company_name: 'Acme 2' }) });
    assert.equal(put2.status, 200);
    const got = await (await fetch(base + '/api/admin/settings', { headers: { cookie } })).json() as typeof complete;
    assert.equal(got.company_name, 'Acme 2');
    assert.deepEqual(got.draft, draft);

    const secret = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...complete, company_name: 'AKIA' + 'A'.repeat(16) }) });
    assert.equal(secret.status, 400);
    const bad = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...complete, draft: { answer: 'maybe', drafting_table: '' } }) });
    assert.equal(bad.status, 400);
    // DRAFT is required: "No DRAFT" is refused as a new answer, and so is an answer with no drafting table.
    const noDraft = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...complete, draft: { answer: 'no-draft', drafting_table: '' } }) });
    assert.equal(noDraft.status, 400);
    assert.match(await noDraft.text(), /DRAFT is required/);
    const noTable = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...complete, draft: { answer: 'want-to-adopt', drafting_table: '' } }) });
    assert.equal(noTable.status, 400);
    // A drafting table with no answer is refused too: the two go together.
    const noAnswer = await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ ...complete, draft: { answer: '', drafting_table: 'acme/drafting-table' } }) });
    assert.equal(noAnswer.status, 400);

    const old = await fetch(base + '/ui/admin/settings', { headers: { cookie }, redirect: 'manual' });
    assert.equal(old.status, 303);
    assert.equal(old.headers.get('location'), '/ui/setup?fleet=1');
  } finally { server.close(); }
});

test('team member picks are factory identities of people who signed in or are on a product team', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'known-people-'));
  const people = new FileKnownPeopleStore(dir);
  const registry = new InMemoryProductRegistry();
  const { server, base } = await withPortal({ registry, people });
  try {
    const pat = await signIn(base, 'user:pat');
    await signIn(base, 'user:sam');
    await registry.register({ name: 'Widget Shop', repos: ['octocat/Hello-World'], techLead: 'user:lee', pm: 'user:pat', owner: 'user:pat' }, 1);
    const ctx = await (await fetch(base + '/portal-api/guided-setup', { headers: { cookie: pat } })).json() as { choices: { people: string[]; repos: string[]; orgs: string[] } };
    assert.deepEqual(ctx.choices.people, ['user:lee', 'user:pat', 'user:sam']);
    assert.deepEqual(ctx.choices.repos, ['octocat/Hello-World']);
    assert.deepEqual(ctx.choices.orgs, ['octocat']);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'known-people.json'), 'utf8')), ['user:pat', 'user:sam']);
    assert.deepEqual(await new FileKnownPeopleStore(dir).list(), ['user:pat', 'user:sam'], 'known people survive a restart');
  } finally { server.close(); }
});

test('readiness reports missing fleet settings by name and never marks unbuilt checks done', () => {
  const r = fleetReadiness(EMPTY_SETTINGS, [{ identity: 'flow', appSlug: 'acme-flow' }]);
  const by = Object.fromEntries(r.map((x) => [x.id, x]));
  assert.equal(by['fleet-config']!.state, 'missing');
  assert.match(by['fleet-config']!.detail, /Company name/);
  assert.equal(by['github-apps']!.state, 'partly-configured');
  assert.match(by['github-apps']!.detail, /No app configured for: Archie, Cody, Rev, Tessa, Thanos/);
  for (const id of ['agents', 'finley', 'thanos', 'tessa']) assert.equal(by[id]!.state, 'not-checked');
  assert.deepEqual(setupChoices([], EMPTY_SETTINGS, 'user:a', ['user:b']).people, ['user:a', 'user:b']);
});


test('the portal process lets Flo use the fleet configuration saved in the chat for a brand-new product', async () => {
  const src = await readFile(new URL('../src/server.ts', import.meta.url), 'utf8');
  const entry = src.slice(src.indexOf('if (import.meta.url === pathToFileURL(process.argv[1] ?? \'\').href)'));
  assert.ok(entry.length > 0);
  assert.doesNotMatch(entry, /newProductDefaults:\s*\(\)\s*=>\s*\(\{\}\)/, 'the entrypoint must not override the saved fleet configuration with empty defaults');
});

test('a brand-new product saved after fleet configuration gets past the settings check in Flo\'s run', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(complete) });
    const res = await fetch(base + '/portal-api/products', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'brand-new-one', name: 'Brand New One', kind: 'new', repos: [], techLead: 'user:admin', pm: 'user:admin' }) });
    assert.equal(res.status, 201);
    const body = await res.json() as { flowRun: { state: string; failure?: string } };
    assert.doesNotMatch(body.flowRun.failure ?? '', /Fill in github_org/);
  } finally { server.close(); }
});

test('an existing product\'s finished onboarding does not say Flo is still onboarding it', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    const res = await fetch(base + '/portal-api/products', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'existing-one', name: 'Existing One', kind: 'existing', repos: ['octocat/Hello-World'], techLead: 'user:admin', pm: 'user:admin' }) });
    assert.equal(res.status, 201);
    const body = await res.json() as { flowRun: { state: string; result?: string } };
    assert.equal(body.flowRun.state, 'succeeded');
    assert.equal(body.flowRun.result, 'Flo onboarded Existing One on octocat/Hello-World.');
  } finally { server.close(); }
});

test('a Jira backlog choice is described honestly in the brand-new product plan', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    const jira = { ...complete, new_product: { ...complete.new_product, backlog_tool: 'jira', jira_project_key_rule: '{SCOPE}' } };
    await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(jira) });
    const plan = await (await fetch(base + '/portal-api/new-product/plan?name=Ledger&scope_id=ledger', { headers: { cookie } })).json() as { boardDescription: string };
    assert.match(plan.boardDescription, /creating a Jira project is not built yet/);
  } finally { server.close(); }
});

test('a brand-new product with Jira saved as the backlog tool fails with a plain message', async () => {
  const { server, base } = await withPortal();
  try {
    const cookie = await signIn(base, 'user:admin');
    const jira = { ...complete, new_product: { ...complete.new_product, backlog_tool: 'jira', board_title_rule: '', jira_project_key_rule: '{SCOPE}' } };
    await fetch(base + '/portal-api/fleet-settings', { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(jira) });
    const res = await fetch(base + '/portal-api/products', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ productId: 'jira-one', name: 'Jira One', kind: 'new', repos: [], techLead: 'user:admin', pm: 'user:admin' }) });
    const body = await res.json() as { flowRun?: { failure?: string } };
    if (body.flowRun) assert.match(body.flowRun.failure ?? '', /creating a Jira project for a brand-new product is not built yet/);
  } finally { server.close(); }
});

test('a saved "No DRAFT" from before DRAFT was required reads as not answered, and readiness says the drafting table is needed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'retired-no-draft-'));
  try {
    await writeFile(join(dir, 'fleet-settings.json'), JSON.stringify({ ...complete, draft: { answer: 'no-draft', drafting_table: '' }, updated: null }));
    const store = new FileAdminSettingsStore(dir);
    const got = await store.get();
    assert.deepEqual(got.draft, { answer: '', drafting_table: '' });
    const item = fleetReadiness(got, []).find((r) => r.id === 'draft')!;
    assert.equal(item.state, 'missing');
    assert.match(item.detail, /^Needed: .*drafting table/);
    assert.doesNotMatch(item.detail, /Answered|No DRAFT/);
    // Saving other settings over it still works.
    const { draft: _draft, ...rest } = complete;
    const saved = await store.put({ ...rest, company_name: 'Acme 3' }, 'user:admin');
    assert.equal(saved.company_name, 'Acme 3');
    assert.deepEqual(saved.draft, { answer: '', drafting_table: '' });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('readiness: a drafting table needs a valid answer, and a new one is not done until DRAFT is set up in it', async () => {
  const withDraft = (draft: { answer: string; drafting_table: string }) =>
    fleetReadiness(fillSettings({ ...complete, draft }), []).find((r) => r.id === 'draft')!;
  // A table saved with no answer reads as not answered (the chat asks again), never as done.
  const noAnswer = withDraft({ answer: '', drafting_table: 'acme/drafting-table' });
  assert.equal(noAnswer.state, 'missing');
  assert.match(noAnswer.detail, /^Needed: /);
  assert.equal(withDraft({ answer: 'maybe', drafting_table: 'acme/drafting-table' }).state, 'missing');
  const fresh = withDraft({ answer: 'want-to-adopt', drafting_table: 'acme/acme-drafting-table' });
  assert.equal(fresh.state, 'not-set-up');
  assert.match(fresh.detail, /DRAFT is not set up in it yet\. Next: run the DRAFT setup step, node portal\/src\/setup\/cli\.ts --org acme --drafting-table acme\/acme-drafting-table --answer want-to-adopt --out-dir \.\/fleet-setup/);
  assert.equal(withDraft({ answer: 'already-adopted', drafting_table: 'acme/drafting-table' }).state, 'done');
});
