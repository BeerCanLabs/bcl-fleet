// docs/guided-setup.md, "Every setup screen shows the next step" (#266). The factory is a fake fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentWorkDetail } from '../../access/factory-limits.ts';
import { FileProductRegistry, InMemoryProductRegistry, type FlowRunRecord } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { appPages, flowAppOn, permissionHelp } from '../src/setup/app-permissions.ts';
import { GuidedFlowRunner, permissionReads } from '../src/setup/guided-flow.ts';
import type { NewProductDefaults } from '../src/setup/new-product.ts';

const DEFAULTS: NewProductDefaults = {
  github_org: 'example-org', repo_name_rule: '{scope_id}', repo_visibility: 'private', board_title_rule: '{name} board',
  board_columns: ['Backlog', 'Done'], base_branch: 'main', required_checks: ['test'], backlog_tool: 'github',
};
const NO_ANSWER = { summary: 'handled 1 turn(s)', archetype: 'purpose-built' };
const block = (o: Record<string, unknown>) => 'Done.\n\n```json\n' + JSON.stringify({ onboarding: o }) + '\n```\n';

async function setup(permissions: Record<string, string> | null) {
  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat.po', { accessToken: 'tok-1', clientId: 'c', tokenEndpoint: 'http://factory.test/token', resource: 'http://factory.test/api' });
  const fake = { wakes: 0, permissions, run: { runId: 'run-1', state: 'WORKING' } as Record<string, unknown>, live: {} as Record<string, unknown>, reads: 0 };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/wake') && init?.method === 'POST') { fake.wakes += 1; return reply(202, { runId: 'run-1', state: 'STARTING' }); }
    if (path === '/api/v1/runs/run-1') return reply(200, fake.run);
    if (path.endsWith('/github-app/installations') && fake.permissions) {
      fake.reads += 1;
      return reply(200, { configured: true, owners: [{ org: 'example-org', app: 'flow-old-name', installed: true, permissions: fake.permissions, ...fake.live }] });
    }
    return reply(404, { error: 'not_found' });
  }) as typeof fetch;
  const runner = new GuidedFlowRunner({ factoryUrl: 'http://factory.test', flowAgentId: 'acme-flow', registry, sessions, fetch: fetchImpl, findInstalled: false });
  const product = await registry.register({ name: 'Notes', kind: 'new', repos: [], techLead: 'user:pat.po', pm: 'user:pat.po' } as never);
  const auth = { principal: 'user:pat.po', sessionId: session.id };
  const start = () => runner.start({ product, authorization: auth, defaults: DEFAULTS });
  const later = async (run: Record<string, unknown>): Promise<FlowRunRecord> => {
    fake.run = { runId: 'run-1', ...run };
    const saved = (await registry.get(product.productId))!;
    const flow = await runner.refreshRun(saved.flowRun!, auth, saved);
    await registry.recordFlowRun(product.productId, flow);
    return flow;
  };
  return { fake, start, later, registry, product, runner, auth, sessions };
}
const WITH = { metadata: 'read', administration: 'write' };
const WITHOUT = { metadata: 'read', contents: 'write' };

test('Flo is not woken while her GitHub App lacks Administration (write)', async () => {
  const s = await setup(WITHOUT);
  const run = await s.start();
  assert.equal(s.fake.wakes, 0);
  assert.equal(run.state, 'failed');
  assert.match(run.failure!, /Flo was not started, because her GitHub App does not have Administration \(write\)/);
  assert.equal(run.onboarding?.permission?.kind, 'add');
  assert.equal((await s.registry.get(s.product.productId))!.flowRun!.failure, run.failure);
  s.fake.permissions = WITH;
  assert.equal((await s.start()).state, 'running');
  assert.equal(s.fake.wakes, 1);
});

test('Flo starts as before when the factory cannot say what her app holds', async () => {
  const s = await setup(null);
  assert.equal((await s.start()).state, 'running');
});

test('a run that ends without an answer says so plainly', async () => {
  const s = await setup(WITH);
  await s.start();
  const going = await s.later({ state: 'WORKING', stages: { workerStarted: 'x', firstModelCall: 'y' } });
  assert.equal(going.progress, 'Flo is working on the repo, the board and sdlc.yaml. (run run-1)');
  const run = await s.later({ state: 'DONE', result: NO_ANSWER });
  assert.equal(run.state, 'failed');
  assert.equal(run.onboarding?.report?.noAnswer, true);
  assert.match(run.failure!, /^Flo's run run-1 ended without an answer, so the portal cannot tell whether she created example-org\/notes/);
  assert.match(run.failure!, /give this run id to a factory admin/);
});

test('a run that used all its steps says so, also in the factory\'s older words, and still names a missing permission', async () => {
  for (const result of [{ output: { stopped: 'step_limit' } }, { stopped: 'step_limit' }, { reply: 'I could not finish that within the steps I am allowed.' }]) {
    const s = await setup(WITH);
    await s.start();
    const run = await s.later({ state: 'DONE', result });
    assert.equal(run.state, 'failed');
    assert.match(run.failure!, /^Flo ran out of steps before she finished, so the portal cannot tell whether she created example-org\/notes.*Start Flo again/);
    const t = await setup(WITH);
    await t.start();
    t.fake.permissions = WITHOUT;
    const no = await t.later({ state: 'DONE', result });
    assert.match(no.failure!, /^Flo ran out of steps before she finished, and her GitHub App does not have Administration/);
    assert.equal(no.onboarding?.permission?.kind, 'add');
  }
});

test('a reply in words without an onboarding answer is shown', async () => {
  const s = await setup(WITH);
  await s.start();
  const run = await s.later({ state: 'DONE', result: { ...NO_ANSWER, reply: 'GitHub refused to create the board.' } });
  assert.match(run.failure!, /She said: "GitHub refused to create the board\."/);
});

test('a run without an answer while Administration is missing names that permission', async () => {
  const s = await setup(WITH);
  await s.start();
  s.fake.permissions = WITHOUT;
  const run = await s.later({ state: 'DONE', result: NO_ANSWER });
  assert.match(run.failure!, /ended without an answer, and her GitHub App does not have Administration/);
  assert.equal(run.onboarding?.permission?.kind, 'add');
});

test('a refusal while the app holds Administration asks to accept it on the installation', async () => {
  const s = await setup(WITH);
  await s.start();
  const run = await s.later({ state: 'DONE', result: block({ stopped: 'app_cannot_create_repos' }) });
  assert.equal(run.onboarding?.permission?.kind, 'accept');
  assert.equal(run.onboarding?.permission?.links[0]!.url, 'https://github.com/organizations/example-org/settings/installations');
});

test('after onboarding, nobody is asked to change Flo\'s app', async () => {
  const s = await setup(WITH);
  s.fake.live = { currentApp: 'flow-new' };
  await s.start();
  const run = await s.later({ state: 'DONE', result: block({ repo: 'example-org/notes', repoExisted: false, board: 'example-org/projects/7', sdlcCommit: '0123456789abcdef0123456789abcdef01234567' }) });
  assert.equal(run.state, 'succeeded', run.failure);
  assert.equal(run.onboarding?.permission, undefined);
  assert.doesNotMatch(run.progress, /Administration/);
});

test('a failed factory run shows the error it stored', async () => {
  const s = await setup(WITH);
  await s.start();
  const run = await s.later({ state: 'FAILED', result: { error: 'the model did not answer' } });
  assert.equal(run.failure, 'the model did not answer');
});

test('permission links stay on GitHub and use the current app name when the factory gives it', () => {
  const now = permissionHelp('add', 'Flo', { org: 'acme', app: 'old', currentApp: 'flow-new', installationId: 42 }, 'acme', ['administration:write'], 'https://github.com')!;
  assert.deepEqual(now.links.map((l) => l.url), ['https://github.com/organizations/acme/settings/apps/flow-new/permissions', 'https://github.com/organizations/acme/settings/installations/42']);
  const odd = appPages({ org: 'evil.example/x', app: '../x' }, 'acme', 'https://github.com')!;
  assert.equal(odd.permissions, 'https://github.com/organizations/acme/settings/apps');
  assert.equal(appPages({}, 'not an org', 'https://github.com'), null);
  assert.equal(flowAppOn({ status: 200, body: { owners: [{ org: 'other', permissions: WITH }] } }, 'acme'), null);
});

test('Cody is said to be unable to build only when the factory has no workspaces', () => {
  assert.match(agentWorkDetail(false), /Building waits for a factory feature/);
  assert.doesNotMatch(agentWorkDetail('no-repo'), /Building waits for a factory feature/);
  assert.match(agentWorkDetail('no-repo'), /Cody can build once a product has a repo/);
  assert.doesNotMatch(agentWorkDetail('unknown'), /Building waits for a factory feature/);
});

test('without the current app name, permission help leads to the organization\'s list and does not use the stored name', () => {
  for (const kind of ['add', 'accept'] as const) {
    const h = permissionHelp(kind, 'Flo', { org: 'BeerCanLabs', app: 'flow-agent-factory-c33a' }, 'BeerCanLabs', ['administration:write'], 'https://github.com')!;
    const apps = 'https://github.com/organizations/BeerCanLabs/settings/apps';
    assert.equal(h.app, '');
    assert.equal(JSON.stringify(h).includes('flow-agent-factory-c33a'), false);
    assert.equal(h.links[kind === 'accept' ? 1 : 0]!.url, apps);
    assert.equal(h.links[kind === 'accept' ? 1 : 0]!.label, "Open BeerCanLabs's GitHub Apps");
    assert.match(h.text, /open BeerCanLabs's list of GitHub Apps, open Flo's app there, then Permissions & events/i);
    assert.doesNotMatch(h.text, /first link/);
    if (kind === 'accept') assert.equal(h.links[0]!.url, 'https://github.com/organizations/BeerCanLabs/settings/installations');
  }
  const live = permissionHelp('add', 'Flo', { org: 'acme', app: 'old', currentApp: 'flow-new', appOwner: { login: 'pat', type: 'User' }, installationId: 42 }, 'acme', ['administration:write'], 'https://github.com')!;
  assert.deepEqual(live.links.map((l) => l.url), ['https://github.com/settings/apps/flow-new/permissions', 'https://github.com/organizations/acme/settings/installations/42']);
});

test('a failed factory run whose error looks like a secret is recorded as failed without the secret', async () => {
  const s = await setup(WITH);
  await s.start();
  const token = 'ghp_' + 'a1B2c3D4e5'.repeat(4);
  const run = await s.later({ state: 'FAILED', result: { error: `GitHub refused the token ${token}` } });
  assert.equal(run.state, 'failed');
  assert.equal(run.failure, 'The reason the factory gave is not shown: it holds something that looks like a password or key. Read it in the factory.');
  const saved = (await s.registry.get(s.product.productId))!.flowRun!;
  assert.equal(saved.state, 'failed');
  assert.equal(JSON.stringify(saved).includes(token), false);
});

test('one request reads Flo\'s permission once, and the next request reads it again', async () => {
  const s = await setup(WITH);
  await s.start();
  const request = permissionReads();
  s.fake.run = { runId: 'run-1', state: 'DONE', result: block({ stopped: 'app_cannot_create_repos' }) };
  s.fake.reads = 0;
  await request(async () => {
    const saved = (await s.registry.get(s.product.productId))!;
    const run = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
    assert.equal(run.onboarding?.permission?.kind, 'accept');
    assert.equal(await s.runner.setupPermission(s.auth, 'example-org'), 'held');
    assert.equal(s.fake.reads, 1);
  });
  s.fake.permissions = WITHOUT;
  await permissionReads()(async () => {
    const lacks = await s.runner.setupPermission(s.auth, 'example-org');
    assert.equal(lacks !== 'held' && lacks?.kind, 'add');
  });
  assert.equal(s.fake.reads, 2);
});

test('an answer in words that holds something like a secret is not shown, and she is not quoted as saying so', async () => {
  const s = await setup(WITH);
  await s.start();
  const token = 'ghp_' + 'a1B2c3D4e5'.repeat(4);
  const run = await s.later({ state: 'DONE', result: { reply: `I stopped with the token ${token}` } });
  assert.equal(run.state, 'failed');
  assert.match(run.failure!, /What Flo answered is not shown: /);
  assert.doesNotMatch(run.failure!, /She said/);
  assert.equal(JSON.stringify(run).includes(token), false);
});

test('a run saved when people were told to take Administration away is read without that advice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'removal-advice-'));
  const old = new FileProductRegistry(dir);
  await old.register({ name: 'Notes', repos: ['acme/notes'], techLead: 'user:a', pm: 'user:a' });
  const progress = 'Flo onboarded Notes. ' + "Flo's GitHub App also holds Administration (write), which she needs only while she sets up a repo. When no repo is being set up, the person who manages the app removes it on GitHub under Permissions & events. Before the next brand-new product, add it again and accept the request. " + 'The default branch is protected.';
  await old.recordFlowRun('notes', { runId: 'r', state: 'succeeded', progress, startedBy: 'user:a', purpose: 'onboarding', onboarding: { permission: { kind: 'remove', text: 'x', links: [] } as never } });
  const run = (await new FileProductRegistry(dir).get('notes'))!.flowRun!;
  assert.equal(run.progress, 'Flo onboarded Notes. The default branch is protected.');
  assert.deepEqual(run.onboarding, {});
});
