// The install, upgrade and status commands against a slow or failing factory: each thing is read once, several at a
// time, no request waits for ever, reads are tried again, writes are not, and a part-done install can be finished.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';

const context = (extra: Partial<CommandCtx> = {}): CommandCtx => ({
  env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' }, retryDelaysMs: [10, 10], ...extra,
});

async function fleet(factory: FakeFactory, ctx: CommandCtx, ...args: string[]) {
  const cap = captureIo();
  const code = await runFleet([...args, '--url', factory.url], cap.io, ctx);
  return { code, out: cap.stdout, err: cap.stderr };
}

const install = (f: FakeFactory, ctx: CommandCtx) => fleet(f, ctx, 'install', '--yes');
const agentCreates = (f: FakeFactory) => f.writes.filter((w) => w.method === 'POST' && w.path === '/api/v1/agents').length;

test('status at 100 ms a request reads each thing once, 6 to 8 at a time, in under 3 seconds', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    factory.urls.length = 0;
    factory.maxOpen = 0;
    factory.opts.latencyMs = 100;
    const started = Date.now();
    await fleet(factory, ctx, 'status');
    const took = Date.now() - started;
    assert.deepEqual(factory.urls.filter((u, i) => factory.urls.indexOf(u) !== i), [], 'repeated reads');
    assert.ok(factory.maxOpen >= 6 && factory.maxOpen <= 8, `at once: ${factory.maxOpen}`);
    assert.ok(took < 3000, `took ${took} ms for ${factory.urls.length} requests`);
  });
});

test('a factory that stops answering a request ends the command with a message, not a hang', { timeout: 30_000 }, async () => {
  await withFactory({ stall: (_m, path) => path === '/api/v1/whoami' }, async (factory) => {
    const r = await install(factory, context({ requestTimeoutMs: 200 }));
    assert.equal(r.code, 1);
    assert.match(r.err, /did not answer GET \/api\/v1\/whoami within 0\.2 seconds/);
    assert.equal(factory.writes.length, 0);
  });
});

test('a read answered 502 once is tried again', async () => {
  let failures = 1;
  await withFactory({ answer: (m, p) => (m === 'GET' && p === '/api/v1/models' && failures-- > 0 ? { status: 502, body: {} } : undefined) }, async (factory) => {
    const r = await install(factory, context());
    assert.equal(r.code, 4, r.err + r.out);
  });
});

test('a write that fails is sent once and never again', async () => {
  let posts = 0;
  await withFactory({ answer: (m, p) => (m === 'POST' && p === '/api/v1/agents' ? (posts++, { status: 502, body: {} }) : undefined) }, async (factory) => {
    const r = await install(factory, context());
    assert.equal(r.code, 1);
    assert.equal(posts, 1);
  });
});

for (const again of ['upgrade', 'install']) {
  test(`after a 502 part way through install, ${again} finishes it without creating anything twice`, async () => {
    let posts = 0;
    await withFactory({ answer: (m, p) => (m === 'POST' && p === '/api/v1/agents' && ++posts === 3 ? { status: 502, body: {} } : undefined) }, async (factory) => {
      const ctx = context();
      const first = await install(factory, ctx);
      assert.equal(first.code, 1, first.out);
      assert.match(first.err, /fleet upgrade/);
      assert.equal(factory.agents.size, 2);
      const status = await fleet(factory, ctx, 'status');
      assert.match(status.out, /did not finish/);

      const second = await fleet(factory, ctx, again, '--yes');
      assert.equal(second.code, 4, second.err + second.out);
      assert.equal(factory.agents.size, 6);
      assert.equal(agentCreates(factory), 6);
    });
  });
}

test('an upgrade never writes over what a product added to a policy after the plan was read', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    const [flo, rev] = ['acme-flow', 'acme-rev'].map((id) => factory.agents.get(id)!);
    for (const a of [flo!, rev!]) a.policy.routes = [];
    // While the upgrade writes the first policy, a product is set up and the factory adds its team to the second.
    let second = '';
    factory.beforePolicyWrite = (id) => {
      if (second) return;
      second = id === flo!.id ? rev!.id : flo!.id;
      const other = factory.agents.get(second)!;
      other.policy = { ...other.policy, teams: ['fleet-shop'] };
      other.policyWrites = (other.policyWrites ?? 0) + 1;
    };
    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out + r.err, new RegExp(`policy for ${second} changed since the plan`));
    assert.deepEqual(factory.agents.get(second)!.policy.teams, ['fleet-shop']);
    // Run again, it reads the policy as it is now and keeps the team.
    factory.opts.teams = true;
    factory.teams.set('fleet-shop', { id: 'fleet-shop', name: 'Shop', members: [], channels: [] });
    await fleet(factory, ctx, 'upgrade', '--yes');
    assert.deepEqual(factory.agents.get(second)!.policy.teams, ['fleet-shop']);
    assert.notDeepEqual(factory.agents.get(second)!.policy.routes, []);
  });
});

test('a policy the factory refuses for another reason than a change since the plan is said with that reason', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    factory.agents.get('acme-flow')!.policy.routes = [];
    factory.refusePolicy = 'action_grants_differ';
    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out + r.err, /policy for acme-flow failed \(HTTP 409, action_grants_differ\)/);
    assert.doesNotMatch(r.out + r.err, /changed since the plan/);
  });
});

test('an upgrade rewrites a soul text the installer wrote and leaves one edited on the factory', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    const home = ctx.env!.BCL_FLEET_HOME!;
    const flo = factory.agents.get('acme-flow')!;
    const current = flo.soul!;
    // What an earlier install wrote, recorded as that install would have.
    editRecord(home, (record) => { record.lastApplied.agents['acme-flow'].soul = 'You are Flow, the conductor.'; });
    flo.soul = 'You are Flow, the conductor.';
    const rev = factory.agents.get('acme-rev')!;
    rev.soul = 'You are Rev. Be kind.';

    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(flo.soul, current, r.out);
    assert.equal(rev.soul, 'You are Rev. Be kind.');
    assert.match(r.out, /acme-rev's soul text differs/);
  });
});

test('an upgrade applies a published definition that changed under the same version', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    const home = ctx.env!.BCL_FLEET_HOME!;
    // The saved definition from the earlier install lacks a skill the published one now lists.
    editSavedDefinition(home, (def) => { const flo = def.roles.find((x: any) => x.role === 'flow'); flo.skills = flo.skills.filter((s: any) => s.id !== 'onboard-product'); });
    const flo = factory.agents.get('acme-flow')!;
    flo.skills = flo.skills.filter((s) => s.id !== 'onboard-product');

    await fleet(factory, ctx, 'upgrade', '--yes');
    assert.ok(flo.skills.some((s) => s.id === 'onboard-product'), JSON.stringify(flo.skills));
  });
});

test('an upgrade reports a skill whose content changed under the same version', async () => {
  await withFactory({}, async (factory) => {
    const ctx = context();
    await install(factory, ctx);
    const quiet = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.doesNotMatch(quiet.out, /changed without a new version/);
    editRecord(ctx.env!.BCL_FLEET_HOME!, (record) => {
      const key = Object.keys(record.lastApplied.skills).find((k) => k.startsWith('board-ops@'))!;
      record.lastApplied.skills[key] = 'sha256:what-was-registered';
    });
    const r = await fleet(factory, ctx, 'upgrade', '--yes');
    assert.equal(r.code, 4);
    assert.match(r.out, /board-ops changed without a new version/);
    // It stays reported until the version changes.
    assert.match((await fleet(factory, ctx, 'upgrade', '--yes')).out, /board-ops changed without a new version/);
  });
});

function hostDir(home: string): string {
  return join(home, 'fleet', readdirSync(join(home, 'fleet'))[0]!);
}
function editRecord(home: string, change: (record: any) => void) {
  const file = join(hostDir(home), 'record.json');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  change(record);
  writeFileSync(file, JSON.stringify(record));
}
function editSavedDefinition(home: string, change: (def: any) => void) {
  const dir = join(hostDir(home), 'definitions');
  for (const name of readdirSync(dir)) {
    const def = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    change(def);
    writeFileSync(join(dir, name), JSON.stringify(def));
  }
}
