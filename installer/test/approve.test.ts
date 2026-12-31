// `fleet approve`: what the agents may do is approved from a list the person read, in that person's name, and nothing
// else is (docs/it/install.md, "Approve what the agents may do"). Local factory fake with an adoption queue and approved
// actions; no real factory is asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { readApprovals, type ApprovalList } from '../src/approvals.ts';
import { buildDefinition } from '../src/definition.ts';
import { fleetDir } from '../src/store.ts';
import { httpTransport } from '../src/factory.ts';
import { TEST_PORTAL_IMAGE, type FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

type Run = (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
const TOLD = 'yes, approve all of that for our six agents';
const definition = buildDefinition({ commit: 'abcdef1' });

async function installed(opts: FakeFactoryOptions, work: (f: FakeFactory, run: Run, env: NodeJS.ProcessEnv, ctx: CommandCtx) => Promise<void>) {
  await withFactory({ approvals: {}, approveOnRegister: false, ...opts }, async (f) => {
    const env = { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' };
    const ctx: CommandCtx = { env };
    const run: Run = async (...args) => {
      const cap = captureIo();
      const code = await runFleet([...args, '--url', f.url], cap.io, ctx);
      return { code, out: cap.stdout, err: cap.stderr };
    };
    await run('install', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    for (const p of f.packages.values()) p.tests = 'passed';
    f.writes.length = 0;
    await work(f, run, env, ctx);
  });
}
const listed = async (run: Run): Promise<ApprovalList> => JSON.parse((await run('approve', '--json')).out).list as ApprovalList;
const skillsNow = (f: FakeFactory) => Object.fromEntries([...f.agents.values()].filter((a) => a.id.startsWith('acme-') || definition.roles.some((r) => a.id.endsWith(r.role))).map((a) => [a.id, a.skills]));

test('the list says exactly what would be approved, and asking for it writes nothing', async () => {
  await installed({}, async (f, run) => {
    const shown = await run('approve');
    assert.equal(shown.code, 4, 'something waits for a person');
    assert.deepEqual(f.writes, [], 'nothing is written');
    assert.deepEqual(f.approvals, []);
    const list = await listed(run);
    assert.deepEqual(list.waits, []);
    assert.equal(list.agents.length, 6);
    for (const role of definition.roles) {
      const a = list.agents.find((x) => x.agent.endsWith(`-${role.role}`))!;
      assert.deepEqual(a.skills.map((s) => s.id).sort(), role.skills.map((s) => s.id).sort(), role.role);
      assert.deepEqual(a.portal, role.addons?.fleet?.actions ?? []);
      for (const s of a.skills) {
        assert.equal(s.package, f.packages.get(`${s.id}@${s.version}`)!.packageHash);
        assert.deepEqual(s.permissions.map((p) => `${p.system} ${p.method} ${p.path}`), f.packages.get(`${s.id}@${s.version}`)!.actions.filter((x) => x.route === 'github').map((x) => `${x.route} ${x.method} ${x.path}`));
        assert.ok(shown.out.includes(`${s.id}@${s.version}`));
        for (const p of s.permissions) assert.ok(shown.out.includes(`${p.system}: ${p.method} ${p.path}`), p.path);
      }
    }
    const rev = list.agents.find((a) => a.agent.endsWith('-rev'))!;
    assert.match(shown.out, new RegExp(`helpers ${rev.helpers[0]}`));
    assert.ok(shown.out.includes(`--list ${list.id} --told-by-person`), 'the next command, with the id of this list');
  });
});

test('that list is approved with the person\'s words, each agent starts again once, and then nothing is left', async () => {
  await installed({}, async (f, run, env) => {
    const list = await listed(run);
    const done = await run('approve', '--list', list.id, '--told-by-person', TOLD);
    assert.equal(done.code, 0, done.out + done.err);
    for (const a of list.agents) {
      assert.deepEqual(f.agents.get(a.agent)!.skills.map((s) => `${s.id}@${s.version}`).sort(), a.skills.map((s) => `${s.id}@${s.version}`).sort());
      if (a.portal.length) assert.deepEqual((f.agents.get(a.agent)!.policy.addons as { fleet: { actions: unknown } }).fleet.actions, a.portal);
    }
    assert.deepEqual([...f.deployed].sort(), list.agents.map((a) => a.agent).sort(), 'once each');
    assert.equal(new Set(f.approvals.filter((a) => a.path.includes('/registry/')).map((a) => a.path)).size, list.catalog.length);
    for (const a of f.approvals.filter((x) => x.body.reason !== undefined)) assert.ok(String(a.body.reason).includes(TOLD) && String(a.body.reason).includes(list.id));
    const lines = readFileSync(join(fleetDir(f.url, env), 'approvals.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.deepEqual(lines.map((l) => [l.event, l.list, l.told, l.as]), [['asked', list.id, TOLD, 'user:admin'], ['done', list.id, TOLD, 'user:admin']]);
    assert.deepEqual(lines[1]!.approved, list.agents);

    const again = await run('approve');
    assert.equal(again.code, 0);
    assert.match(again.out, /Nothing to approve/);
    // The id of a list that is done approves nothing more.
    const n = f.writes.length;
    assert.equal((await run('approve', '--list', list.id, '--told-by-person', TOLD)).code, 4);
    assert.equal(f.writes.length, n);
  });
});

test('anything that changed since the list was read is not approved: the new list is shown', async () => {
  await installed({}, async (f, run) => {
    const changes: Array<[string, () => void]> = [
      ['a system more in an agent\'s rules', () => { const p = [...f.agents.values()].find((a) => a.id.endsWith('-cody'))!.policy; p.routes = [...p.routes as string[], 'slack']; }],
      ['a permission more in a skill', () => { [...f.packages.values()].find((p) => p.actions.some((a) => a.route === 'github'))!.actions.push({ id: 'more', route: 'github', method: 'DELETE', path: '/repos/{owner}/{repo}', hold: false }); }],
      ['a helper more', () => { const p = [...f.agents.values()].find((a) => a.id.endsWith('-rev'))!.policy; p.subagents = [...p.subagents as string[], 'another']; }],
    ];
    for (const [what, change] of changes) {
      const list = await listed(run);
      change();
      const r = await run('approve', '--list', list.id, '--told-by-person', TOLD);
      assert.equal(r.code, 4, what);
      assert.match(r.out, /Nothing was approved: this is no longer the list/);
      assert.doesNotMatch(r.out, new RegExp(list.id));
      assert.deepEqual(f.writes, [], what);
    }
  });
});

test('a package that is not the one this fleet ships is never on the list, and neither is what the factory has not checked', async () => {
  await installed({}, async (f, run) => {
    const all = await listed(run);
    const [stranger, unchecked, failed] = all.catalog as [string, string, string];
    f.packages.get(stranger)!.packageHash = 'e'.repeat(64);
    f.packages.get(unchecked)!.tests = 'pending-build';
    f.packages.get(failed)!.tests = 'failed';
    const list = await listed(run);
    const on = list.agents.flatMap((a) => a.skills.map((s) => `${s.id}@${s.version}`));
    for (const k of [stranger, unchecked, failed]) assert.ok(!on.includes(k) && !list.catalog.includes(k), k);
    assert.deepEqual(list.waits.map((w) => w.kind).sort(), ['later', 'look', 'look']);
    assert.match((await run('approve')).out, new RegExp(`the factory's ${stranger.replace('@', ' ')} is not the package this fleet version ships`));
    assert.equal((await run('approve', '--list', list.id, '--told-by-person', TOLD)).code, 0);
    assert.equal(f.catalogSkills.get(stranger), 'pending');
    assert.ok(![...f.agents.values()].some((a) => a.skills.some((s) => `${s.id}@${s.version}` === stranger)));
  });
});

test('a person without the right gets the factory\'s refusal; one who may only decide on skills gets part of it, and the rest waits for a policy owner', async () => {
  await installed({ approvals: { mayApprove: false } }, async (f, run) => {
    const list = await listed(run);
    const r = await run('approve', '--list', list.id, '--told-by-person', TOLD);
    assert.equal(r.code, 1);
    assert.match(r.out, /the factory refused \(HTTP 403, forbidden\); it takes the role admin/);
    assert.ok(Object.values(skillsNow(f)).every((s) => s.length === 0));
    assert.equal((await listed(run)).id, list.id, 'the same list still waits');
  });
  await installed({ approvals: { maySetPolicy: false } }, async (f, run) => {
    const first = await listed(run);
    const r = await run('approve', '--list', first.id, '--told-by-person', TOLD);
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /refused {3} \S+-cody: \d+ permissions? on github: the factory refused \(HTTP 403/);
    // A policy owner does the rest. An action with an admin's own hold keeps it.
    f.opts.approvals = {};
    const cody = [...f.agents.values()].find((a) => a.id.endsWith('-cody'))!;
    const one = f.packages.get(`${cody.skills[0]!.id}@${cody.skills[0]!.version}`)!.actions.find((a) => a.route === 'github' && !a.hold)!;
    f.granted.set(cody.id, new Map([[`github ${one.method} ${one.path}`, true]]));
    const rest = await listed(run);
    assert.ok(rest.agents.every((a) => a.skills.length === 0 && a.permissions.length > 0));
    assert.equal((await run('approve', '--list', rest.id, '--told-by-person', TOLD)).code, 0);
    assert.equal(f.granted.get(cody.id)!.get(`github ${one.method} ${one.path}`), true);
    assert.equal((await run('approve')).code, 0);
  });
});

test('after a call that got no answer nothing more is sent, and what is left can be approved after', async () => {
  await installed({}, async (f, run, _env, ctx) => {
    const list = await listed(run);
    let calls = 0;
    let after = 0;
    f.opts.stall = (method, path) => {
      if (calls === 3 && method !== 'GET') after += 1;
      return method === 'POST' && path.endsWith('/adoption/approve') && ++calls === 3;
    };
    ctx.requestTimeoutMs = 1500;
    const cut = await run('approve', '--list', list.id, '--told-by-person', TOLD);
    assert.equal(cut.code, 3);
    assert.match(cut.out, /no answer, so it is not known whether it is approved/);
    assert.match(cut.out, /not tried/);
    assert.equal(after, 0);
    f.opts.stall = undefined;
    const rest = await listed(run);
    assert.equal(rest.agents.flatMap((a) => a.skills).length, list.agents.flatMap((a) => a.skills).length - 2);
    assert.equal((await run('approve', '--list', rest.id, '--told-by-person', TOLD)).code, 0);
    assert.equal((await run('approve')).code, 0);
  });
});

test('the words of the person and the list go together, and what cannot be read is said', async () => {
  await installed({}, async (f, run) => {
    const { id } = await listed(run);
    for (const args of [['--list', id], ['--told-by-person', TOLD], ['--list', id, '--told-by-person', 'yes'], ['--list', id, '--told-by-person', `use ghp_${'a'.repeat(36)} for it`]]) {
      const r = await run('approve', ...args);
      assert.equal(r.code, 2, args.join(' '));
      assert.doesNotMatch(r.err, /ghp_/);
    }
    f.opts.answer = (method, path) => (path.endsWith('/action-grants') ? { status: 500, body: { error: 'boom' } } : undefined);
    const r = await run('approve');
    assert.equal(r.code, 1);
    assert.match(r.err, /could not read the approved actions of \S+ \(HTTP 500, boom\), so what is to approve is not known/);
    assert.deepEqual(f.writes, []);
  });
});

test('an agent the fleet has not put on the factory, or a skill it has not registered, comes with the upgrade', async () => {
  await installed({}, async (f) => {
    const cody = [...f.agents.keys()].find((id) => id.endsWith('-cody'))!;
    f.agents.delete(cody);
    const list = await readApprovals({
      transport: httpTransport(f.url, 'test-token'), factory: f.url, company: cody.slice(0, -5), packages: ({ id, version }) => [f.packages.get(`${id}@${version}`)?.packageHash ?? ''],
      definition: { ...definition, roles: definition.roles.map((r) => (r.role === 'rev' ? { ...r, skills: [...r.skills, { id: 'new-one', version: '9.0.0' }] } : r)) },
    });
    assert.deepEqual(list.waits.filter((w) => w.kind === 'upgrade').map((w) => w.text), [`${cody} is not on the factory`, 'the factory does not have new-one 9.0.0 yet']);
  });
});
