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
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { parseFrontMatter } from '../src/dor/validate.ts';
import { GroomingWorkspace } from '../src/grooming/workspace.ts';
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


const prdMd = readFileSync(new URL('../../process/templates/examples/prd.example.md', import.meta.url), 'utf8');
const skillMd = readFileSync(new URL('../../skills/archie-groom/SKILL.md', import.meta.url), 'utf8');
const groomingMd = readFileSync(new URL('../../process/grooming.md', import.meta.url), 'utf8');

const teamA = [
  { id: 'pat.po', role: 'product_owner' },
  { id: 'tl.lee', role: 'tech_lead' },
];
const teamB = [
  { id: 'other.pm', role: 'product_owner' },
  { id: 'other.tl', role: 'tech_lead' },
];

function workspace(): GroomingWorkspace {
  const store = new GroomingWorkspace();
  store.propose({
    productId: 'widget-shop',
    prd: prdMd,
    team: teamA,
    approval_rule: { roles: ['product_owner'] },
  });
  return store;
}

test('breaking down an unapproved epic is refused', () => {
  const store = workspace();
  assert.throws(() => store.breakdown('widget-shop', 1), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'epic_unapproved');
    return true;
  });
});

test('a member without the required role cannot unlock breakdown', () => {
  const store = workspace();
  const result = store.approveEpic({ productId: 'widget-shop', epicNumber: 1, actor: 'tl.lee' });
  assert.equal(result.epic.decision.counts, false);
  assert.equal(result.move_on.approved, false);
  assert.throws(() => store.breakdown('widget-shop', 1), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'epic_unapproved');
    return true;
  });
});

test('an agent approval never counts and does not unlock breakdown', () => {
  const store = workspace();
  const result = store.approveEpic({ productId: 'widget-shop', epicNumber: 1, actor: 'archie[bot]' });
  assert.equal(result.epic.decision.counts, false);
  assert.match(result.epic.decision.reason, /agent identities never approve/);
  assert.throws(() => store.breakdown('widget-shop', 1), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'epic_unapproved');
    return true;
  });
});

test('an approval of an older version does not unlock breakdown', () => {
  const store = workspace();
  store.approveEpic({ productId: 'widget-shop', epicNumber: 1, actor: 'pat.po' });
  store.bumpItem('widget-shop', 'epic-1', 2);
  store.bumpItem('widget-shop', 'map-1', 2);
  assert.throws(() => store.breakdown('widget-shop', 1), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'epic_unapproved');
    return true;
  });
});

test('approving with the right role lets Archie break the epic into stories', () => {
  const store = workspace();
  const approved = store.approveEpic({ productId: 'widget-shop', epicNumber: 1, actor: 'pat.po' });
  assert.equal(approved.epic.decision.counts, true);
  assert.equal(approved.map.decision.counts, true);
  assert.equal(approved.move_on.approved, true);
  const breakdown = store.breakdown('widget-shop', 1);
  assert.equal(breakdown.status, 'broken_down');
  assert.equal(breakdown.stories.length, 3);
  assert.deepEqual(breakdown.stories.map((s) => s.ref), ['#2', '#3', '#4']);
  for (const story of breakdown.stories) {
    const header = parseFrontMatter(story.markdown);
    assert.equal(header.kind, 'story');
    assert.equal(header.epic, '#1');
    assert.equal(header.product, 'widget-shop');
    assert.ok(Array.isArray(header.acceptance_criteria) && header.acceptance_criteria.length >= 1);
    assert.deepEqual(header.signatures, []);
  }
});

test('a second product team cannot see the first team\'s grooming', () => {
  const store = workspace();
  store.propose({
    productId: 'other-shop',
    prd: prdMd.replaceAll('widget-shop', 'other-shop').replaceAll('example-org/widget-shop', 'example-org/other-shop'),
    team: teamB,
    approval_rule: { roles: ['product_owner'] },
  });
  const seen = store.view('widget-shop', 'pat.po');
  assert.equal(seen.productId, 'widget-shop');
  assert.throws(() => store.view('widget-shop', 'other.pm'), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'grooming_forbidden');
    return true;
  });
  const other = store.view('other-shop', 'other.pm');
  assert.equal(other.productId, 'other-shop');
  assert.notEqual(other.proposal.product, 'widget-shop');
  assert.throws(() => store.view('other-shop', 'pat.po'), (err: unknown) => {
    assert.equal((err as { code?: string }).code, 'grooming_forbidden');
    return true;
  });
});

test('the process and skill state that only approved epics move on', () => {
  assert.match(groomingMd, /Only approved epics move on/);
  assert.match(groomingMd, /unapproved epic/);
  assert.match(groomingMd, /second product team cannot see/);
  assert.match(skillMd, /only approved epics move on/i);
  assert.match(skillMd, /Never approve your own proposal/);
});

test('CLI: unapproved breakdown is refused; right-role approval then stories; other team cannot list', () => {
  const cli = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
  const prdPath = fileURLToPath(new URL('../../process/templates/examples/prd.example.md', import.meta.url));
  const data = mkdtempSync(join(tmpdir(), 'groom-move-on-'));
  const teamPath = join(data, 'team.yaml');
  writeFileSync(teamPath, '- id: pat.po\n  role: product_owner\n- id: tl.lee\n  role: tech_lead\n');

  const proposed = spawnSync(process.execPath, [
    cli, 'propose', prdPath, '--product', 'widget-shop', '--team', teamPath, '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(proposed.status, 0, proposed.stderr);
  assert.match(proposed.stdout, /status: proposed/);

  const refused = spawnSync(process.execPath, [
    cli, 'breakdown', '--product', 'widget-shop', '--epic', '1', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /epic_unapproved/);

  const wrong = spawnSync(process.execPath, [
    cli, 'approve', '--product', 'widget-shop', '--epic', '1', '--actor', 'tl.lee',
    '--instruction', 'record approval', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(wrong.status, 1);
  const still = spawnSync(process.execPath, [
    cli, 'breakdown', '--product', 'widget-shop', '--epic', '1', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(still.status, 1);

  const approved = spawnSync(process.execPath, [
    cli, 'approve', '--product', 'widget-shop', '--epic', '1', '--actor', 'pat.po',
    '--instruction', 'record approval', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(approved.status, 0, approved.stderr);
  assert.match(approved.stdout, /"approved": true/);

  const broken = spawnSync(process.execPath, [
    cli, 'breakdown', '--product', 'widget-shop', '--epic', '1', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(broken.status, 0, broken.stderr);
  assert.match(broken.stdout, /FLEET-BREAKDOWN v1/);
  assert.match(broken.stdout, /story #2/);
  assert.match(broken.stdout, /story #3/);
  assert.match(broken.stdout, /story #4/);

  const hidden = spawnSync(process.execPath, [
    cli, 'list', '--product', 'widget-shop', '--actor', 'other.pm', '--data', data,
  ], { encoding: 'utf8' });
  assert.equal(hidden.status, 1);
  assert.match(hidden.stderr, /grooming_forbidden/);
  assert.doesNotMatch(hidden.stdout, /widget-shop/);
});

test('API: unapproved breakdown is refused; approved epic becomes stories; other team cannot read grooming', async () => {
  let actor = 'pat.po';
  const registry = new InMemoryProductRegistry();
  const grooming = new GroomingWorkspace();
  const server = createPortal({
    registry,
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => actor,
    grooming,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const regA = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team: teamA,
      }),
    });
    assert.equal(regA.status, 201);
    const regB = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'other.pm'),
      body: JSON.stringify({
        name: 'Other Shop',
        repos: ['example-org/other-shop'],
        techLead: 'other.tl',
        pm: 'other.pm',
        team: teamB,
      }),
    });
    assert.equal(regB.status, 201);
    const po = await signIn(base, 'pat.po');
    const other = await signIn(base, 'other.pm');

    const proposed = await fetch(base + '/api/products/widget-shop/grooming/propose', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ prd: prdMd }),
    });
    assert.equal(proposed.status, 201);

    const refused = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST', headers: po });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, 'epic_unapproved');

    const approved = await fetch(base + '/api/products/widget-shop/grooming/epics/1/approve', {
      method: 'POST',
      headers: po,
      body: JSON.stringify({ actor: 'pat.po' }),
    });
    assert.equal(approved.status, 201);
    const broken = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST', headers: po });
    assert.equal(broken.status, 200);
    const body = (await broken.json()) as { stories: Array<{ ref: string }>; status: string };
    assert.equal(body.status, 'broken_down');
    assert.equal(body.stories.length, 3);

    actor = 'other.pm';
    const hidden = await fetch(base + '/api/products/widget-shop/grooming', { headers: other });
    assert.equal(hidden.status, 404);
    const leak = await hidden.text();
    assert.doesNotMatch(leak, /Customers can self-serve/);
    assert.doesNotMatch(leak, /FLEET-PROPOSAL/);

    actor = 'pat.po';
    const visible = await fetch(base + '/api/products/widget-shop/grooming', { headers: po });
    assert.equal(visible.status, 200);
    const shown = (await visible.json()) as { productId: string; packet: string };
    assert.equal(shown.productId, 'widget-shop');
    assert.match(shown.packet, /FLEET-PROPOSAL v1/);
  } finally { server.close(); }
});

test('API: epic approval needs a signed-in session and records the signed-in person, not an actor named in the body', async () => {
  const grooming = new GroomingWorkspace();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    grooming,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team: teamA }),
    });
    assert.equal(reg.status, 201);
    const anonPropose = await fetch(base + '/api/products/widget-shop/grooming/propose', { method: 'POST', body: JSON.stringify({ prd: prdMd }) });
    assert.equal(anonPropose.status, 401);
    const tl = await signIn(base, 'tl.lee');
    const proposed = await fetch(base + '/api/products/widget-shop/grooming/propose', { method: 'POST', headers: tl, body: JSON.stringify({ prd: prdMd }) });
    assert.equal(proposed.status, 201);

    const anonApprove = await fetch(base + '/api/products/widget-shop/grooming/epics/1/approve', { method: 'POST', body: JSON.stringify({ actor: 'pat.po' }) });
    assert.equal(anonApprove.status, 401);
    const anonBreakdown = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST' });
    assert.equal(anonBreakdown.status, 401);

    // Signed in as the tech lead, the body claims the product owner. The approval is recorded for the tech lead.
    const spoof = await fetch(base + '/api/products/widget-shop/grooming/epics/1/approve', { method: 'POST', headers: tl, body: JSON.stringify({ actor: 'pat.po' }) });
    assert.equal(spoof.status, 201);
    const spoofBody = (await spoof.json()) as { epic: { memberId: string; decision: { counts: boolean } } };
    assert.equal(spoofBody.epic.memberId, 'tl.lee');
    assert.equal(spoofBody.epic.decision.counts, false);
    const stillRefused = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST', headers: tl });
    assert.equal(stillRefused.status, 409);

    const po = await signIn(base, 'pat.po');
    const approved = await fetch(base + '/api/products/widget-shop/grooming/epics/1/approve', { method: 'POST', headers: po, body: JSON.stringify({ actor: 'someone.else' }) });
    const approvedBody = (await approved.json()) as { epic: { memberId: string } };
    assert.equal(approvedBody.epic.memberId, 'pat.po');
    const broken = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST', headers: po });
    assert.equal(broken.status, 200);
  } finally { server.close(); }
});

test('API: breakdown stories carry layer and api_contract (#85 head)', async () => {
  const grooming = new GroomingWorkspace();
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'pat.po',
    grooming,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl.lee', pm: 'pat.po', team: teamA }),
    });
    assert.equal(reg.status, 201);
    const po = await signIn(base, 'pat.po');
    assert.equal((await fetch(base + '/api/products/widget-shop/grooming/propose', { method: 'POST', headers: po, body: JSON.stringify({ prd: prdMd }) })).status, 201);
    assert.equal((await fetch(base + '/api/products/widget-shop/grooming/epics/1/approve', { method: 'POST', headers: po })).status, 201);
    const broken = await fetch(base + '/api/products/widget-shop/grooming/epics/1/breakdown', { method: 'POST', headers: po });
    assert.equal(broken.status, 200);
    const out = (await broken.json()) as { stories: Array<{ title: string; markdown: string }> };
    assert.ok(out.stories.length >= 2);
    const front = parseFrontMatter(out.stories.find((s) => s.title === 'Orders API')!.markdown) as Record<string, unknown>;
    assert.equal(front.layer, 'backend');
    assert.deepEqual(front.api_contract, { role: 'defines', name: 'Orders API' });
    const ui = out.stories.filter((s) => s.title !== 'Orders API');
    assert.ok(ui.length >= 1);
    for (const s of ui) {
      const fm = parseFrontMatter(s.markdown) as Record<string, unknown>;
      assert.equal(fm.layer, 'frontend', s.title);
      const contract = fm.api_contract as { role: string; defined_by?: string };
      assert.equal(contract.role, 'consumes', s.title);
      assert.ok(contract.defined_by, s.title);
    }
  } finally { server.close(); }
});
