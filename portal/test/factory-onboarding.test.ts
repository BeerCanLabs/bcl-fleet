// #202, #203: Save of a brand-new product wakes Flow in the factory with everything the onboard-product skill needs, and
// the portal reports onboarding as succeeded only when Flow's result names the repo, the board and the sdlc.yaml commit.
// The factory is a fake fetch; no real factory, GitHub or token is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { FactoryFlowRunner, SDLC_BOARD_PLACEHOLDER, onboardingInput, onboardingReport } from '../src/setup/factory-flow.ts';
import { InMemoryProductRegistry, type FlowRunRecord, type Product } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import type { NewProductDefaults } from '../src/setup/new-product.ts';

const DEFAULTS: NewProductDefaults = {
  github_org: 'example-org',
  repo_name_rule: '{scope_id}',
  repo_visibility: 'private',
  board_title_rule: '{name} board',
  board_columns: ['Backlog', 'In Progress', 'Done'],
  base_branch: 'main',
  required_checks: ['test'],
  backlog_tool: 'github',
};

const SHA = '0123456789abcdef0123456789abcdef01234567';
const GOOD = 'Done. Repo, board and sdlc.yaml are in place.\n\n```json\n' +
  JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', board: 'example-org/projects/7', boardUrl: 'https://github.com/orgs/example-org/projects/7', sdlcCommit: SHA } }) +
  '\n```\n';

interface Fake { wakes: Array<Record<string, any>>; run: Record<string, unknown> }

async function setup(wakeState = 'STARTING') {
  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat.po', { accessToken: 'tok-1', clientId: 'c', tokenEndpoint: 'http://factory.test/token', resource: 'http://factory.test/api' });
  const fake: Fake = { wakes: [], run: { runId: 'run-1', state: 'WORKING' } };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/wake') && init?.method === 'POST') {
      fake.wakes.push(JSON.parse(String(init.body)));
      return reply(202, { runId: 'run-1', state: wakeState, ...(wakeState === 'DONE' ? { result: fake.run.result } : {}) });
    }
    if (path === '/api/v1/runs/run-1') return reply(200, fake.run);
    return reply(404, { error: 'not_found' });
  }) as typeof fetch;
  const runner = new FactoryFlowRunner({ factoryUrl: 'http://factory.test', flowAgentId: 'acme-flow', registry, sessions, fetch: fetchImpl, findInstalled: false });
  const product = await registry.register({ name: 'Brand New Notes', kind: 'new', repos: [], techLead: 'user:pat.po', pm: 'user:pat.po' } as never);
  const auth = { principal: 'user:pat.po', sessionId: session.id };
  return { registry, runner, fake, product, auth };
}

async function finish(s: Awaited<ReturnType<typeof setup>>, run: Record<string, unknown>): Promise<{ flow: FlowRunRecord; product: Product }> {
  const started = await s.runner.start({ product: s.product, authorization: s.auth, defaults: DEFAULTS });
  assert.equal(started.state, 'running');
  assert.equal(started.purpose, 'onboarding');
  s.fake.run = { runId: 'run-1', ...run };
  const saved = (await s.registry.get(s.product.productId))!;
  const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
  await s.registry.recordFlowRun(s.product.productId, flow);
  return { flow, product: (await s.registry.get(s.product.productId))! };
}

test('the wake input carries the onboarding Flow needs, computed from fleet configuration, and the message names the skill and its order', async () => {
  const s = await setup();
  await s.runner.start({ product: s.product, authorization: s.auth, defaults: DEFAULTS });
  const input = s.fake.wakes[0]!.input as Record<string, any>;
  assert.equal(input.event.type, 'product-saved');
  const o = input.onboarding;
  assert.equal(o.ready, true);
  assert.equal(o.skill, 'onboard-product');
  assert.equal(o.org, 'example-org');
  assert.equal(o.repoName, 'brand-new-notes');
  assert.equal(o.repo, 'example-org/brand-new-notes');
  assert.equal(o.visibility, 'private');
  assert.equal(o.template, null);
  assert.equal(o.boardTitle, 'Brand New Notes board');
  assert.deepEqual(o.boardColumns, ['Backlog', 'In Progress', 'Done']);
  assert.equal(o.boardTemplate, null);
  assert.equal(o.baseBranch, 'main');
  assert.equal(o.commitMessage, 'Add sdlc.yaml for Brand New Notes');
  assert.equal(o.boardPlaceholder, SDLC_BOARD_PLACEHOLDER);
  // The exact sdlc.yaml text, with the board placeholder the skill replaces.
  const doc = parse(o.sdlcYaml) as Record<string, any>;
  assert.equal(doc.repo, 'example-org/brand-new-notes');
  assert.equal(doc.base_branch, 'main');
  assert.deepEqual(doc.required_checks, ['test']);
  assert.equal(doc.backlog.project, SDLC_BOARD_PLACEHOLDER);
  assert.equal(doc.product.backlog.board, SDLC_BOARD_PLACEHOLDER);
  assert.equal(doc.product.scope_id, 'brand-new-notes');
  assert.match(input.message, /onboard-product skill/);
  assert.match(input.message, /create_product_repo.*then create_linked_board.*then commit_sdlc_yaml/);
  assert.match(input.message, /"onboarding": \{"repo"/);
  assert.equal(input.fleetConfiguration.github_org, 'example-org');
});

test('DONE without a structured result: the run is failed and says plainly that no repo was created', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: 'handled 1 turn(s)' });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flow's run run-1 in the factory finished, but no repo was created, no board was created and sdlc.yaml was not committed for Brand New Notes. Start Flow again to finish onboarding; each step is safe to repeat.");
  assert.equal(flow.progress, "Flow's run run-1 in the factory finished without onboarding Brand New Notes.");
  assert.deepEqual(product.repos, []);
  assert.equal(product.board, undefined);
  assert.equal(product.flowRun?.state, 'failed');
});

test('DONE with only the repo: the repo is claimed, the run is failed and names what is missing', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: '```json\n{"onboarding": {"repo": "example-org/brand-new-notes"}}\n```' });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flow's run run-1 in the factory finished, but no board was created and sdlc.yaml was not committed for Brand New Notes. The repo example-org/brand-new-notes is recorded. Start Flow again to finish onboarding; each step is safe to repeat.");
  assert.deepEqual(product.repos, ['example-org/brand-new-notes']);
  assert.equal(product.sdlcCommit, undefined);
});

test('DONE with the repo, board and commit: they are recorded and the run succeeded', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: GOOD });
  assert.equal(flow.state, 'succeeded');
  assert.equal(flow.progress, "Flow's run run-1 in the factory onboarded Brand New Notes: repo example-org/brand-new-notes, board example-org/projects/7, sdlc.yaml commit 0123456789ab.");
  assert.deepEqual(product.repos, ['example-org/brand-new-notes']);
  assert.equal(product.board, 'example-org/projects/7');
  assert.equal(product.boardUrl, 'https://github.com/orgs/example-org/projects/7');
  assert.equal(product.sdlcCommit, SHA);
  assert.equal(product.appVisibility, undefined, 'the portal on a factory does not claim what Cody and Rev can see');
  // Checked again later, an onboarded product's run is left as it is.
  const again = await s.runner.refreshRun(product.flowRun!, s.auth, product);
  assert.equal(again, product.flowRun);
});

test('a board in another org than the repo, or a malformed commit, is not accepted', async () => {
  const s = await setup();
  const { flow } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', board: 'other-org/projects/7', sdlcCommit: 'not-a-sha' } }) });
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /but no board was created and sdlc\.yaml was not committed for Brand New Notes/);
});

test('a run the factory answers DONE at once is checked the same way', async () => {
  const s = await setup('DONE');
  s.fake.run = { runId: 'run-1', state: 'DONE', result: 'nothing to report' };
  const flow = await s.runner.start({ product: s.product, authorization: s.auth, defaults: DEFAULTS });
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /finished, but no repo was created/);
});

test('a run recorded as succeeded before #203 without the repo is shown as failed when it is next read', async () => {
  const s = await setup();
  const legacy: FlowRunRecord = { runId: 'run-0', state: 'succeeded', progress: "Flow's run run-0 in the factory finished.", result: 'handled 1 turn(s)', startedBy: 'user:pat.po' };
  await s.registry.recordFlowRun(s.product.productId, legacy);
  const saved = (await s.registry.get(s.product.productId))!;
  const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /^Flow's run run-0 in the factory finished, but no repo was created/);
});

test('an existing product, and a map go run, are not onboarding: DONE stays succeeded', async () => {
  const s = await setup();
  const existing = await s.registry.register({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' } as never);
  const started = await s.runner.start({ product: existing, authorization: s.auth, defaults: DEFAULTS });
  assert.equal(started.purpose, undefined);
  assert.equal((s.fake.wakes[0]!.input as Record<string, unknown>).onboarding, undefined);
  s.fake.run = { runId: 'run-1', state: 'DONE', result: 'ok' };
  assert.equal((await s.runner.refreshRun(started, s.auth, existing)).state, 'succeeded');
});

test('fleet configuration that is not filled in: Flow is not woken and the run says what is missing', async () => {
  const s = await setup();
  const flow = await s.runner.start({ product: s.product, authorization: s.auth, defaults: { ...DEFAULTS, github_org: '' } });
  assert.equal(s.fake.wakes.length, 0);
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, 'Flow was not started, because fleet configuration is missing github_org. Fill it in, then start Flow again.');
});

test('onboardingReport reads the last json block, a bare object, or an object result', () => {
  assert.deepEqual(onboardingReport(GOOD), { repo: 'example-org/brand-new-notes', board: 'example-org/projects/7', boardUrl: 'https://github.com/orgs/example-org/projects/7', sdlcCommit: SHA });
  assert.equal(onboardingReport({ onboarding: { repo: 'a/b' } }).repo, 'a/b');
  assert.equal(onboardingReport('first ```json\n{"onboarding":{"repo":"a/old"}}\n``` then ```json\n{"onboarding":{"repo":"a/new"}}\n```').repo, 'a/new');
  assert.equal(onboardingReport('All set: {"onboarding": {"repo": "a/b", "sdlcCommit": "abcdef1"}} Thanks.').sdlcCommit, 'abcdef1');
  assert.deepEqual(onboardingReport('handled 1 turn(s)'), {});
  assert.deepEqual(onboardingReport(undefined), {});
});

test('onboardingInput: a template repo and board template pass through; Jira is refused', () => {
  const p = { productId: 'brand-new-notes', name: 'Brand New Notes', kind: 'new', repos: [], techLead: 't', pm: 'p', createdAt: '', team: [] } as unknown as Product;
  const o = onboardingInput(p, { ...DEFAULTS, repo_template: 'example-org/service-template', board_template_project: 'example-org/projects/2' });
  assert.ok(o.ready);
  if (o.ready) {
    assert.equal(o.template, 'example-org/service-template');
    assert.equal(o.boardTemplate, 'example-org/projects/2');
  }
  const jira = onboardingInput(p, { ...DEFAULTS, backlog_tool: 'jira' });
  assert.deepEqual(jira, { ready: false, missing: ['jira'], jiraNotBuilt: true });
});
