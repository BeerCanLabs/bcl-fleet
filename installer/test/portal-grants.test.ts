// The Portal actions the install grants each agent (docs/it/install-path.md, "Each agent's Portal actions"), and that no
// shared token for agents is asked for or sent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet, type CommandCtx } from '../src/command.ts';
import { buildDefinition } from '../src/definition.ts';
import { GCP_THANOS_SKILL } from '../src/cloud.ts';
import { addonActionsOf, readActions } from '../src/skill-package.ts';
import { installFleet } from '../../fleet/install.ts';
import { ROUTES } from '../../portal/src/access-policy.ts';
import { addonErrors, TEST_PORTAL_IMAGE, type FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const definition = buildDefinition({ commit: 'abcdef1' });
const actionsOf = (role: string) => definition.roles.find((r) => r.role === role)?.addons?.fleet?.actions;
const granted = (f: FakeFactory, id: string) => (f.agents.get(id)!.policy.addons as { fleet?: { actions: unknown[] } } | undefined)?.fleet?.actions;

async function withFleet(opts: FakeFactoryOptions, work: (f: FakeFactory, run: (...args: string[]) => Promise<{ code: number; text: string }>) => Promise<void>) {
  await withFactory({ realSkillShapes: true, ...opts }, async (factory) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token', PORTAL_AGENT_TOKENS: `rev=${'q'.repeat(40)}` } };
    await work(factory, async (...args) => {
      const cap = captureIo();
      const code = await runFleet([...args, '--url', factory.url], cap.io, ctx);
      return { code, text: cap.stdout + cap.stderr };
    });
  });
}
const INSTALL = ['install', '--yes', '--portal-image', TEST_PORTAL_IMAGE];

test('every declared Portal action is one the Portal lets exactly that agent use', () => {
  for (const role of definition.roles) {
    for (const a of role.addons?.fleet?.actions ?? []) {
      const path = a.path.replace(/\{(\w+)\}/g, ':$1');
      const rule = ROUTES.find((r) => r.path === path && r.methods.split(' ').includes(a.method));
      assert.ok(rule?.agents?.includes(role.role as 'thanos'), `${role.role}: ${a.method} ${a.path}`);
      assert.equal(a.hold, false);
    }
  }
  for (const role of ['flow', 'rev', 'archie', 'tessa', 'thanos']) assert.ok(actionsOf(role)!.length, role);
  assert.deepEqual(actionsOf('rev')!.map((a) => a.method), ['PUT']);
  assert.ok(!actionsOf('flow')!.some((a) => a.path.endsWith('/size-check')));
  assert.ok(!actionsOf('archie')!.some((a) => a.path.endsWith('/start')));
  assert.equal(actionsOf('cody'), undefined);
  assert.deepEqual(addonActionsOf(GCP_THANOS_SKILL, 'fleet'), actionsOf('thanos'), 'the same on either cloud');
  // Nothing an agent is granted changes what a fleet admin decides.
  for (const r of definition.roles) for (const a of r.addons?.fleet?.actions ?? []) assert.ok(a.method === 'GET' || !/environment$|config|settings/.test(a.path), a.path);
});

test('a manifest\'s actions are read as the factory reads them, and a wrong one is an issue', () => {
  const manifest = (action: string, routes = '[github, "addon:fleet"]', smoke = 'read_x') => `spec: 1\nrequires:\n  routes: ${routes}\nactions:\n${action}smoke:\n  action: ${smoke}\n  input: {}\n`;
  const good = '  - id: read_x\n    route: addon:fleet\n    method: GET\n    path: /api/x/{id}\n    hold: false\n';
  assert.deepEqual(readActions(manifest(good)), { issues: [], actions: [{ id: 'read_x', route: 'addon:fleet', method: 'GET', path: '/api/x/{id}', hold: false }] });
  assert.deepEqual(readActions('spec: 1\nsmoke:\n  action: anything\n'), { issues: [], actions: [] });
  for (const [bad, says] of [
    [manifest(good.replace('    hold: false\n', '')), /hold: Required/], [manifest(good + good), /unique/], [manifest(good, '[github]'), /not in requires\.routes/],
    [manifest(good.replace('{id}', '*')), /path/], [manifest(good.replace('{id}', 'a{id}')), /path/], [manifest(good.replace('{id}', 'a?b=1')), /path/], [manifest(good.replace('{id}', '{id}/')), /path/],
    [manifest(good.replace('GET', 'FETCH')), /method/], [manifest(good + '    extra: 1\n'), /unknown field/], [manifest(good, undefined, 'other'), /smoke\.action/],
  ] as const) assert.match(readActions(bad).issues.join('\n'), says);
});

test('the install grants each agent exactly its actions, keeps the rest of its policy, and changes nothing when run again', async () => {
  await withFleet({}, async (f, run) => {
    const first = await run(...INSTALL);
    assert.match(first.text, /granted {2}acme-thanos: granted 8 Portal actions/);
    for (const role of ['flow', 'rev', 'archie', 'thanos', 'tessa']) assert.deepEqual(granted(f, `acme-${role}`), actionsOf(role));
    for (const role of ['cody']) assert.equal(f.agents.get(`acme-${role}`)!.policy.addons, undefined);
    const thanos = f.agents.get('acme-thanos')!;
    assert.ok(!JSON.stringify(thanos.policy.routes).includes('addon:'), 'never among the routes');
    // What others put in the policy stays, another add-on's grants included.
    f.addons.set('other', { ...f.addons.get('fleet')!, name: 'other' });
    thanos.policy = { ...thanos.policy, budget: { daily: 5 }, addons: { other: { actions: [] }, fleet: { actions: [], note: 'kept' } } };
    assert.match((await run('status')).text, /open step {2}acme-thanos: its Portal actions are not the ones/);
    await run('upgrade', '--yes');
    assert.deepEqual(thanos.policy.addons, { other: { actions: [] }, fleet: { actions: actionsOf('thanos'), note: 'kept' } });
    assert.deepEqual(thanos.policy.budget, { daily: 5 });
    const writes = f.writes.filter((w) => w.path.endsWith('/policy')).length;
    assert.match((await run('upgrade', '--yes')).text, /unchanged {2}acme-thanos/);
    assert.equal(f.writes.filter((w) => w.path.endsWith('/policy')).length, writes);
    assert.match((await run('status')).text, /unchanged {2}acme-tessa: has its 5 Portal actions/);
  });
});

test('a policy that changed in between is read again, and its change is kept', async () => {
  await withFleet({}, async (f, run) => {
    let left = 2;
    f.beforePolicyWrite = (id) => {
      const a = f.agents.get(id)!;
      // Only once the agent is there and the grants are being written.
      if (id !== 'acme-thanos' || !f.addons.has('fleet') || left-- <= 0) return;
      a.policy = { ...a.policy, changedByOthers: left };
      a.policyWrites = (a.policyWrites ?? 0) + 1;
    };
    await run(...INSTALL);
    const { policy } = f.agents.get('acme-thanos')!;
    assert.equal(policy.changedByOthers, 0);
    assert.deepEqual(granted(f, 'acme-thanos'), actionsOf('thanos'));
    f.agents.get('acme-thanos')!.policy = { ...policy, addons: {} };
    left = 1_000;
    const r = await run('upgrade', '--yes');
    assert.match(r.text, /open step {2}acme-thanos: .*kept changing/);
  });
});

test('a Portal that was removed and installed again gets its agents back', async () => {
  await withFleet({}, async (f, run) => {
    await run(...INSTALL);
    f.removeAddon('fleet');
    assert.deepEqual(granted(f, 'acme-thanos'), undefined);
    assert.match((await run('upgrade', '--yes')).text, /open step {2}acme-thanos: .*the Portal is not installed/);
    await run('upgrade', '--yes', '--portal-image', TEST_PORTAL_IMAGE);
    for (const role of ['thanos', 'tessa']) assert.deepEqual(granted(f, `acme-${role}`), actionsOf(role));
  });
});

test('an action whose skill is not adopted yet is an open step, and is granted by the next run after it is', async () => {
  await withFleet({ skillsAutoAdopt: false }, async (f, run) => {
    const r = await run(...INSTALL);
    assert.match(r.text, /open step {2}acme-thanos: its Portal actions are not granted: the skill that declares them is not adopted yet/);
    assert.equal(r.code, 4);
    for (const role of definition.roles) f.agents.get(`acme-${role.role}`)!.skills = role.skills.map(({ id, version }) => ({ id, version }));
    await run('upgrade', '--yes');
    assert.deepEqual(granted(f, 'acme-thanos'), actionsOf('thanos'));
  });
});

test('a factory without agent calls to add-ons: those skills and grants are left out, the rest is installed, and it is said', async () => {
  await withFleet({ addonCalls: false }, async (f, run) => {
    f.agents.set('acme-thanos', { id: 'acme-thanos', policy: {}, models: { models: [] }, skills: [{ id: 'aws-deploy', version: '0.0.1' }], credentials: [] });
    const r = await run(...INSTALL);
    assert.match(r.text, /aws-deploy 0\.0\.13 was not put on acme-thanos: this fleet version needs a factory that supports agent calls to add-ons/);
    assert.match(r.text, /open step {2}acme-tessa: .*needs a factory that supports agent calls to add-ons/);
    assert.equal(r.code, 4, 'parked on open steps, not failed');
    const rules = definition.roles.find((r) => r.role === 'thanos')!.skills.find((s) => s.id === 'rules')!;
    assert.deepEqual(f.agents.get('acme-thanos')!.skills, [{ id: 'aws-deploy', version: '0.0.1' }, { id: 'rules', version: rules.version }], 'it keeps the version it has, and gets the skill that needs no add-on');
    assert.ok(!f.skillUploads.some((u) => ['aws-deploy', 'qa'].includes(u.id)));
    assert.ok(f.skillUploads.some((u) => u.id === 'board-ops'));
    assert.ok(f.addons.has('fleet'));
    assert.ok([...f.agents.values()].every((a) => a.policy.addons === undefined));
  });
});

test('a factory whose features cannot be read: nothing is guessed', async () => {
  for (const reply of [{ status: 404, body: { error: 'not_found' } }, { status: 200, body: 'not a description' }]) {
    await withFleet({ answer: (_m, path) => (path === '/api/v1/openapi.json' ? reply : undefined) }, async (f, run) => {
      const r = await run(...INSTALL);
      assert.match(r.text, /open step {2}acme-thanos: .*could not be read; run the command again/);
      assert.ok(!f.skillUploads.some((u) => u.id === 'qa'));
      assert.ok(f.addons.has('fleet'));
    });
  }
});

test('no shared token for agents is asked for or sent', async () => {
  assert.ok(addonErrors('fleet', { image: TEST_PORTAL_IMAGE, settings: { PORTAL_AGENT_TOKENS: 'x' } }).length);
  await withFleet({}, async (f, run) => {
    const all = [await run('install', '--plan-only'), await run(...INSTALL), await run('status'), await run('status', '--verify', '--yes')].map((r) => r.text).join('\n');
    assert.doesNotMatch(all, /PORTAL_AGENT_TOKEN/);
    assert.ok(!all.includes('q'.repeat(40)));
    assert.equal(JSON.stringify(f.addonPutBodies).includes('PORTAL_AGENT'), false);
  });
});

test('upgrade warns, before applying, that it will drop a wake entry added by hand', async () => {
  await withFactory({}, async (factory) => {
    const ctx: CommandCtx = { env: { BCL_FLEET_HOME: tempHome(), FACTORY_TOKEN: 'test-token' } };
    const run = async (...args: string[]) => {
      const cap = captureIo();
      await runFleet([...args, '--url', factory.url], cap.io, ctx);
      return cap.stdout + cap.stderr;
    };
    await run('install', '--yes');
    assert.doesNotMatch(await run('upgrade', '--plan-only'), /wake-list/);
    const flo = factory.agents.get('acme-flow')!;
    (flo.policy.wakeAgents as string[]).push('acme-ux-designer');
    const writes = factory.writes.length;
    assert.match(await run('upgrade', '--plan-only'), /warn wake-list: .*acme-ux-designer.*acme-flow/);
    assert.equal(factory.writes.length, writes);
    assert.match(await run('upgrade', '--yes', '--json'), /warning: .*acme-ux-designer/);

    // The one command says so too, before it applies.
    (flo.policy.wakeAgents as string[]).push('acme-ux-designer');
    const lines: string[] = [];
    await installFleet({ factoryUrl: factory.url, token: 'test-token', env: ctx.env, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
    const text = lines.join('\n');
    assert.match(text, /warning: .*acme-ux-designer/);
    assert.ok(text.indexOf('warning: applying') < text.indexOf('Installed the fleet'), text);
  });
});
