// Cody, Rev and Tessa do several jobs at the same time on a factory with teams (docs/it/install-path.md, "Stories at the
// same time"). The factory is a stand-in with the rules of agent-factory 715e00f; no real factory is asked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { readSideBySide } from '../../access/side-by-side.ts';
import { TEST_PORTAL_IMAGE, type FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const TOGETHER = ['acme-cody', 'acme-rev', 'acme-tessa'];
const ALONE = ['acme-flow', 'acme-archie', 'acme-thanos'];
const INSTALL = ['install', '--yes', '--portal-image', TEST_PORTAL_IMAGE];
const UPGRADE = ['upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE];
type Run = (...args: string[]) => Promise<{ code: number; text: string }>;

async function withFleet(opts: FakeFactoryOptions, work: (f: FakeFactory, run: Run) => Promise<void>) {
  await withFactory({ realSkillShapes: true, realKeymasterShapes: true, ...opts }, async (f) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } };
    await work(f, async (...args) => {
      const cap = captureIo();
      const code = await runFleet([...args, '--url', f.url], cap.io, ctx);
      return { code, text: cap.stdout + cap.stderr };
    });
  });
}
const teams = (f: FakeFactory, id: string) => f.agents.get(id)!.policy.teams;

test('an install adds one team without members, for Cody, Rev and Tessa only; again, nothing is written', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    assert.match((await run('install', '--plan-only')).text, /acme-cody, acme-rev, acme-tessa are not on the factory yet/);
    assert.equal(f.teams.size, 0, 'a plan sets nothing');
    const first = await run(...INSTALL);
    assert.deepEqual([...f.teams.values()], [{ id: 'acme-fleet', name: 'acme fleet: jobs at the same time', members: [], channels: [] }]);
    for (const id of TOGETHER) assert.deepEqual(teams(f, id), ['acme-fleet'], id);
    for (const id of ALONE) assert.equal(teams(f, id), undefined, `${id} stays one at a time`);
    assert.match(first.text, /ready {2}acme-cody, acme-rev, acme-tessa do several jobs at the same time/);
    const writes = f.writes.filter((w) => /teams|policy/.test(w.path)).length;
    assert.match((await run(...UPGRADE)).text, /ready {2}acme-cody, acme-rev, acme-tessa/);
    assert.match((await run('status')).text, /ready {2}acme-cody, acme-rev, acme-tessa/);
    assert.equal(f.writes.filter((w) => /teams|policy/.test(w.path)).length, writes);
  });
});

test('an upgrade changes nothing else about an agent: its memory and the rest of its policy stay', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    await run(...INSTALL);
    const created = f.agents.get('acme-cody')!;
    for (const id of TOGETHER) delete f.agents.get(id)!.policy.teams;
    created.policy.workspace = { repositories: ['acme/web'] };
    const before = structuredClone([...f.agents.values()]);
    await run(...UPGRADE);
    for (const was of before) {
      const { teams: _t, ...policy } = f.agents.get(was.id)!.policy;
      assert.deepEqual({ ...f.agents.get(was.id)!, policy, policyWrites: 0 }, { ...was, policyWrites: 0 }, was.id);
    }
    assert.equal(f.writes.some((w) => /memory/.test(w.path)), false);
  });
});

test('what somebody else changes in the policy in between stays', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    await run(...INSTALL);
    delete f.agents.get('acme-rev')!.policy.teams;
    let once = true;
    f.beforePolicyWrite = (id) => {
      const a = f.agents.get(id)!;
      if (id === 'acme-rev' && once) { once = false; a.policy = { ...a.policy, budgetUsd: { perMonth: 77 } }; a.policyWrites = (a.policyWrites ?? 0) + 1; }
    };
    await run(...UPGRADE);
    assert.equal(once, false);
    assert.deepEqual([teams(f, 'acme-rev'), f.agents.get('acme-rev')!.policy.budgetUsd], [['acme-fleet'], { perMonth: 77 }]);
  });
});

test('an older factory, or a person who may not keep teams: said clearly, and the install ends as it does otherwise', async () => {
  let usual = -1;
  await withFleet({ teams: true }, async (_f, run) => { usual = (await run(...INSTALL)).code; });
  for (const [opts, says] of [[{}, /not possible yet {2}this factory gives every agent one job at a time\. After a factory update, run factory fleet upgrade/],
    [{ teams: 'refused' }, /open step {2}acme-cody, acme-rev, acme-tessa may do several jobs at the same time once a factory admin runs factory fleet upgrade: you may not keep teams \(HTTP 403\); it takes groups\.manage and policy\.set/]] as const) {
    await withFleet(opts, async (f, run) => {
      const r = await run(...INSTALL);
      assert.match(r.text, says);
      assert.match(r.text, /one job after the other, so stories wait for each other\. Nothing else changes/);
      assert.equal(r.code, usual);
      for (const id of TOGETHER) assert.equal(teams(f, id), undefined);
      assert.ok(f.agents.get('acme-tessa')!.soul, 'the rest is installed');
    });
  }
});

test('a team that somebody chose or deleted is respected', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    f.deletedTeams = ['acme-fleet'];
    const r = await run(...INSTALL);
    assert.match(r.text, /left as it is {2}somebody deleted the team acme-fleet on the factory/);
    assert.equal(f.teams.size, 0);
    f.teams.set('own', { id: 'own', name: 'Own', members: ['user:a'], channels: [] });
    for (const id of TOGETHER) f.agents.get(id)!.policy.teams = ['own'];
    assert.match((await run(...UPGRADE)).text, /ready {2}acme-cody, acme-rev, acme-tessa/);
    for (const id of TOGETHER) assert.deepEqual(teams(f, id), ['own']);
  });
});

test('where another team has a chat channel, these agents go on answering there: nothing is set, and the report says why', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    f.teams.set('payments', { id: 'payments', name: 'Payments', members: ['user:a'], channels: ['discord:1'] });
    const r = await run(...INSTALL);
    assert.match(r.text, /left as it is {2}not set, because the factory has chat channels that belong to a team \(payments\), and there acme-cody, acme-rev, acme-tessa would no longer answer, if they do now\. To have both, choose those teams/);
    assert.deepEqual([[...f.teams.keys()], ...TOGETHER.map((id) => teams(f, id))], [['payments'], undefined, undefined, undefined]);
  });
});

test('what the setup page says: missing, set, not known; on an older factory nothing', async () => {
  await withFleet({ teams: true }, async (f, run) => {
    const read = async (path: string) => {
      const r = await fetch(f.url + path, { headers: { authorization: 'Bearer test-token' } });
      return { status: r.status, body: await r.json() as unknown };
    };
    await run(...INSTALL);
    assert.equal((await readSideBySide(read, TOGETHER)).state, 'ready');
    delete f.agents.get('acme-tessa')!.policy.teams;
    const missing = await readSideBySide(read, TOGETHER);
    assert.equal(missing.state, 'not-set');
    assert.match(missing.detail, /^acme-tessa does one job at a time\. A factory admin runs factory fleet upgrade/);
    assert.equal((await readSideBySide(async (p) => (/policy/.test(p) ? { status: 403, body: {} } : read(p)), TOGETHER)).state, 'unknown');
    assert.equal((await readSideBySide(async () => null, TOGETHER)).state, 'unknown');
    for (const id of TOGETHER) f.agents.get(id)!.policy.teams = ['acme-fleet'];
    assert.equal((await readSideBySide(async (p) => (p === '/api/v1/teams' ? { status: 403, body: {} } : read(p)), TOGETHER)).state, 'ready', 'a person who may not list teams still sees it');
    assert.equal((await readSideBySide(async (p) => (p === '/api/v1/teams' ? { status: 503, body: {} } : read(p)), TOGETHER)).state, 'unknown');
    assert.equal((await readSideBySide(async (p) => (p === '/api/v1/teams' ? { status: 404, body: {} } : read(p)), TOGETHER)).state, 'factory-too-old', 'a factory that was put back to an older version');
  });
});
