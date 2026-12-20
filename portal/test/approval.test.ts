import { test } from 'node:test';

async function signIn(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  assert.equal(res.status, 303);
  return { cookie: res.headers.get('set-cookie')!.split(';')[0]! };
}
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { classifyApproval } from '../src/approval/count.ts';
import { InMemoryApprovalStore } from '../src/approval/store.ts';
import { DEFAULTS, resolveConfig, validateConfig } from '../src/config/schema.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';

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
  { id: 'des.kim', role: 'designer' },
];
const rule = { roles: ['product_owner'] };

test('defaults require product_owner and reject an empty approval rule', () => {
  assert.deepEqual(DEFAULTS.approval_rule.roles, ['product_owner']);
  assert.deepEqual(validateConfig(DEFAULTS), []);
  assert.match(validateConfig(resolveConfig({ approval_rule: { roles: [] } })).join('\n'), /approval_rule.roles/);
  assert.deepEqual(validateConfig(resolveConfig({ approval_rule: { roles: ['product_owner', 'tech_lead'] } })), []);
});

test('a member without the required role does not count', () => {
  const d = classifyApproval({ memberId: 'tl.lee', version: 2 }, team, rule, 2);
  assert.equal(d.counts, false);
  assert.equal(d.class, 'ignored');
  assert.match(d.reason, /not required/);
});

test('a required approver approving an older version does not count', () => {
  const d = classifyApproval({ memberId: 'pat.po', version: 1 }, team, rule, 2);
  assert.equal(d.counts, false);
  assert.equal(d.class, 'stale');
});

test('the right role approving the current version counts', () => {
  const d = classifyApproval({ memberId: 'pat.po', version: 2 }, team, rule, 2);
  assert.equal(d.counts, true);
  assert.equal(d.class, 'counts');
});

test('unknown members, agents, and a role the member does not hold do not count', () => {
  assert.equal(classifyApproval({ memberId: 'rando', version: 1 }, team, rule, 1).counts, false);
  assert.equal(classifyApproval({ memberId: 'flow[bot]', version: 1 }, team, rule, 1).counts, false);
  assert.equal(classifyApproval({ memberId: 'tl.lee', role: 'product_owner', version: 1 }, team, rule, 1).counts, false);
  assert.equal(classifyApproval({ memberId: 'pat.po', version: 3 }, team, rule, 2).class, 'invalid');
});

test('recorded approvals are reclassified when the item version moves', () => {
  const store = new InMemoryApprovalStore();
  store.putItem('widget-shop', 'epic-18', 1);
  store.record('widget-shop', 'epic-18', { memberId: 'pat.po', version: 1 }, team, rule.roles);
  assert.equal(store.list('widget-shop', 'epic-18', team, rule.roles)[0]?.decision.counts, true);
  store.putItem('widget-shop', 'epic-18', 2);
  const stale = store.list('widget-shop', 'epic-18', team, rule.roles)[0];
  assert.equal(stale?.decision.counts, false);
  assert.equal(stale?.decision.class, 'stale');
});

test('API: approvals count only from the required role on the current version', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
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
    assert.equal(reg.status, 201);
    const po = await signIn(base, 'pat.po');
    const tl = await signIn(base, 'tl.lee');
    const item = await fetch(base + '/api/products/widget-shop/items', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ id: 'epic-18', version: 2 }),
    });
    assert.equal(item.status, 201);

    const wrongRole = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST',
      headers: tl,
      body: JSON.stringify({ memberId: 'tl.lee', version: 2 }),
    });
    assert.equal(wrongRole.status, 201);
    assert.equal(((await wrongRole.json()) as { decision: { counts: boolean } }).decision.counts, false);

    const oldVersion = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ memberId: 'pat.po', version: 1 }),
    });
    assert.equal(((await oldVersion.json()) as { decision: { counts: boolean; class: string } }).decision.counts, false);

    const current = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ memberId: 'pat.po', version: 2 }),
    });
    const counted = (await current.json()) as { decision: { counts: boolean } };
    assert.equal(counted.decision.counts, true);

    const listed = (await (await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', { headers: po })).json()) as {
      counting: Array<{ memberId: string; version: number }>;
      approvals: unknown[];
    };
    assert.equal(listed.approvals.length, 3);
    assert.deepEqual(listed.counting.map((a) => ({ memberId: a.memberId, version: a.version })), [
      { memberId: 'pat.po', version: 2 },
    ]);

    const putRule = await fetch(base + '/api/products/widget-shop/config', {
      method: 'PUT',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({ approval_rule: { roles: ['tech_lead'] } }),
    });
    assert.equal(putRule.status, 200);
    const lead = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST',
      headers: tl,
      body: JSON.stringify({ memberId: 'tl.lee', version: 2 }),
    });
    assert.equal(((await lead.json()) as { decision: { counts: boolean } }).decision.counts, true);
    const after = (await (await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', { headers: po })).json()) as {
      counting: Array<{ memberId: string }>;
    };
    assert.ok(after.counting.every((a) => a.memberId === 'tl.lee'));
    assert.equal(after.counting.length, 2);
    assert.ok(!after.counting.some((a) => a.memberId === 'pat.po'));
  } finally { server.close(); }
});

test('API: grooming approvals and team changes need a signed-in session, and the approver is the signed-in person', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team }),
    });
    assert.equal(reg.status, 201);

    const anonTeam = await fetch(base + '/api/products/widget-shop/team', { method: 'PUT', body: JSON.stringify({ team }) });
    assert.equal(anonTeam.status, 401);
    const anonItem = await fetch(base + '/api/products/widget-shop/items', { method: 'POST', body: JSON.stringify({ id: 'epic-18', version: 2 }) });
    assert.equal(anonItem.status, 401);

    const tl = await signIn(base, 'tl.lee');
    const item = await fetch(base + '/api/products/widget-shop/items', { method: 'POST', headers: tl, body: JSON.stringify({ id: 'epic-18', version: 2 }) });
    assert.equal(item.status, 201);

    const anonApproval = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST', body: JSON.stringify({ memberId: 'pat.po', version: 2 }),
    });
    assert.equal(anonApproval.status, 401);
    const anonList = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals');
    assert.equal(anonList.status, 401);

    // Signed in as the tech lead, the body claims to be the product owner. The record names the tech lead,
    // whose role is not required, so the approval does not count.
    const spoof = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST', headers: tl, body: JSON.stringify({ memberId: 'pat.po', version: 2 }),
    });
    assert.equal(spoof.status, 201);
    const rec = (await spoof.json()) as { memberId: string; role: string; decision: { counts: boolean } };
    assert.equal(rec.memberId, 'tl.lee');
    assert.equal(rec.role, 'tech_lead');
    assert.equal(rec.decision.counts, false);

    const po = await signIn(base, 'pat.po');
    const real = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', {
      method: 'POST', headers: po, body: JSON.stringify({ memberId: 'someone.else', version: 2 }),
    });
    const realRec = (await real.json()) as { memberId: string; decision: { counts: boolean } };
    assert.equal(realRec.memberId, 'pat.po');
    assert.equal(realRec.decision.counts, true);

    const teamChange = await fetch(base + '/api/products/widget-shop/team', { method: 'PUT', headers: po, body: JSON.stringify({ team }) });
    assert.equal(teamChange.status, 200);
  } finally { server.close(); }
});

test('API: only a signed-in member of the product team may change the team or the approval rule', async () => {
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const server = createPortal({
    registry,
    configs,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const teamOf = async () => ((await (await fetch(base + '/api/products/widget-shop/team')).json()) as { team: Array<{ id: string; role: string }> }).team;
  const ruleOf = async () => ((await (await fetch(base + '/api/products/widget-shop/config')).json()) as { resolved: { approval_rule: { roles: string[] } } }).resolved.approval_rule.roles;
  try {
    const po = await signIn(base, 'pat.po');
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team }),
    });
    assert.equal(reg.status, 201);
    const malloryTeam = [...team, { id: 'mallory', role: 'product_owner' }];

    // Unsigned team change and config change: 401.
    assert.equal((await fetch(base + '/api/products/widget-shop/team', { method: 'PUT', body: JSON.stringify({ team: malloryTeam }) })).status, 401);
    assert.equal((await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', body: JSON.stringify({ approval_rule: { roles: ['designer'] } }) })).status, 401);

    // Signed in as an outsider: 403, and nothing changes.
    const mallory = await signIn(base, 'mallory');
    assert.equal((await fetch(base + '/api/products/widget-shop/team', { method: 'PUT', headers: mallory, body: JSON.stringify({ team: malloryTeam }) })).status, 403);
    assert.equal((await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', headers: mallory, body: JSON.stringify({ approval_rule: { roles: ['designer'] } }) })).status, 403);
    assert.ok(!(await teamOf()).some((m) => m.id === 'mallory'));
    assert.deepEqual(await ruleOf(), ['product_owner']);

    // Mallory cannot approve her way in: she is not on the team, so her approval does not count.
    await fetch(base + '/api/products/widget-shop/items', { method: 'POST', headers: mallory, body: JSON.stringify({ id: 'epic-18', version: 1 }) });
    const fake = await fetch(base + '/api/products/widget-shop/items/epic-18/approvals', { method: 'POST', headers: mallory, body: JSON.stringify({ role: 'product_owner', version: 1 }) });
    assert.equal(fake.status, 201);
    assert.equal(((await fake.json()) as { decision: { counts: boolean } }).decision.counts, false);

    // A signed-in team member may change both.
    assert.equal((await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', headers: po, body: JSON.stringify({ approval_rule: { roles: ['tech_lead'] } }) })).status, 200);
    assert.deepEqual(await ruleOf(), ['tech_lead']);
    assert.equal((await fetch(base + '/api/products/widget-shop/team', { method: 'PUT', headers: po, body: JSON.stringify({ team }) })).status, 200);

    // No team yet: only the signed-in person who registered the product, if that is recorded.
    await registry.register({ name: 'Owned Shop', repos: ['example-org/owned-shop'], techLead: 'tl.lee', pm: 'pat.po', owner: 'reg.owner' }, 5);
    await registry.register({ name: 'Legacy Shop', repos: ['example-org/legacy-shop'], techLead: 'tl.lee', pm: 'pat.po' }, 5);
    const stored = (registry as unknown as { products: Map<string, { team: unknown[] }> }).products;
    stored.get('owned-shop')!.team = [];
    stored.get('legacy-shop')!.team = [];
    const pat = await signIn(base, 'pat.po');
    assert.equal((await fetch(base + '/api/products/owned-shop/team', { method: 'PUT', headers: pat, body: JSON.stringify({ team }) })).status, 403);
    const owner = await signIn(base, 'reg.owner');
    assert.equal((await fetch(base + '/api/products/owned-shop/config', { method: 'PUT', headers: owner, body: JSON.stringify({ review: { juror_count: 2 } }) })).status, 200);
    assert.equal((await fetch(base + '/api/products/owned-shop/team', { method: 'PUT', headers: owner, body: JSON.stringify({ team }) })).status, 200);
    // No team and no recorded registrant: refuse everyone.
    assert.equal((await fetch(base + '/api/products/legacy-shop/team', { method: 'PUT', headers: pat, body: JSON.stringify({ team }) })).status, 403);
    assert.equal((await fetch(base + '/api/products/legacy-shop/team', { method: 'PUT', body: JSON.stringify({ team }) })).status, 401);
  } finally { server.close(); }
});

test('API: unsigned registration cannot set the team; a signed-in person sets only their own team', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const anon = await fetch(base + '/api/products', {
      method: 'POST',
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'mallory', role: 'product_owner' }] }),
    });
    assert.equal(anon.status, 201);
    const team = ((await (await fetch(base + '/api/products/widget-shop/team')).json()) as { team: Array<{ id: string }> }).team;
    assert.deepEqual(team.map((m) => m.id), ['pat.po', 'tl.lee']);

    const mallory = await signIn(base, 'mallory');
    const other = await fetch(base + '/api/products', {
      method: 'POST',
      headers: mallory,
      body: JSON.stringify({ name: 'Other Shop', repos: ['example-org/other-shop'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }] }),
    });
    assert.equal(other.status, 403);
    const own = await fetch(base + '/api/products', {
      method: 'POST',
      headers: mallory,
      body: JSON.stringify({ name: 'Mallory Shop', repos: ['example-org/mallory-shop'], techLead: 'mallory', pm: 'mallory', team: [{ id: 'mallory', role: 'product_owner' }] }),
    });
    assert.equal(own.status, 201);
  } finally { server.close(); }
});
