// #202, #203: Save of a brand-new product wakes Flo in the factory with everything the onboard-product skill needs, and
// the portal reports onboarding as succeeded only when Flo's result names the repo, the board and the sdlc.yaml commit.
// The factory is a fake fetch; no real factory, GitHub or token is used.
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { FactoryFlowRunner, SDLC_BOARD_PLACEHOLDER, needsOnboardingCheck, onboardingInput, onboardingReport } from '../src/setup/factory-flow.ts';
import { InMemoryProductRegistry, type FlowRunRecord, type Product } from '../src/registry/product.ts';
import { productPage } from '../src/ui/intake.ts';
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

const ONBOARD_SKILL = readFileSync(new URL('../../skills/onboard-product/fleet-skill.yaml', import.meta.url), 'utf8');
const SHA = '0123456789abcdef0123456789abcdef01234567';
const GOOD = 'Done. Repo, board and sdlc.yaml are in place.\n\n```json\n' +
  JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', repoExisted: false, board: 'example-org/projects/7', boardUrl: 'https://github.com/orgs/example-org/projects/7', sdlcCommit: SHA } }) +
  '\n```\n';

/** The repo was proven to be the team's before (test/repo-ownership.test.ts covers how). */
const proof = (repo: string) => ({
  repo, provenBy: 'user:pat.po', githubLogin: 'octo-admin', issue: 7, provenAt: '2026-12-27T01:00:00.000Z',
  codeSha256: 'a'.repeat(64), issuedAt: '2026-12-27T00:00:00.000Z', expiresAt: '2026-12-28T00:00:00.000Z',
});

interface Fake { wakes: Array<Record<string, any>>; run: Record<string, unknown> }

const CURRENT = [{ id: 'rules', version: '9.0.0' }, { id: 'onboard-product', version: '9.0.0' }, { id: 'flow-ops', version: '9.0.0' }];

async function setup(wakeState = 'STARTING', adopted: unknown = CURRENT) {
  const registry = new InMemoryProductRegistry();
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat.po', { accessToken: 'tok-1', clientId: 'c', tokenEndpoint: 'http://factory.test/token', resource: 'http://factory.test/api' });
  const fake: Fake = { wakes: [], run: { runId: 'run-1', state: 'WORKING' } };
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/wake') && init?.method === 'POST') {
      fake.wakes.push({ input: wokenWith(JSON.parse(String(init.body)).input) });
      return reply(202, { runId: 'run-1', state: wakeState, ...(wakeState === 'DONE' ? { result: fake.run.result } : {}) });
    }
    if (path === '/api/v1/runs/run-1') return reply(200, fake.run);
    if (path === '/api/v1/agents/acme-flow/skills' && adopted) return reply(200, { adopted });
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

test('the wake input carries the onboarding Flo needs, computed from fleet configuration, and the message names the skill, which has the order', async () => {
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
  assert.equal(input.message, 'user:pat.po saved the brand-new product Brand New Notes in the Product Portal. Please onboard it for the fleet with the onboard-product skill.');
  const { order } = parse(ONBOARD_SKILL) as { order: string[] };
  assert.match(order.join('\n'), /^create_product_repo with .*base_branch onboarding\.baseBranch, and onboarding\.mark and onboarding\.ownership.*\ncreate_linked_board with .*\ncommit_sdlc_yaml with .*\nend the final answer with one fenced json block \{"onboarding": \{"repo"/);
  assert.equal(input.fleetConfiguration.github_org, 'example-org');
});

test('DONE without a structured result: the run is failed and says plainly that no repo was created', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: 'handled 1 turn(s)' });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flo's run run-1 in the factory finished, but no repo was created, no board was created and sdlc.yaml was not committed for Brand New Notes. Start Flo again to finish onboarding; each step is safe to repeat.");
  assert.equal(flow.progress, "Flo's run run-1 in the factory finished without onboarding Brand New Notes.");
  assert.deepEqual(product.repos, []);
  assert.equal(product.board, undefined);
  assert.equal(product.flowRun?.state, 'failed');
});

test('an answer that cannot be read names older skills as a possible cause, only when the factory did not say the versions', async () => {
  const silent = { state: 'DONE', result: 'handled 1 turn(s)' };
  const onlyRepo = { state: 'DONE', result: '```json\n{"onboarding": {"repo": "example-org/brand-new-notes", "repoExisted": false}}\n```' };
  const cause = / each step is safe to repeat\. A possible cause: the factory did not say which skill versions Flo has, and with skills older than rules \d+\.\d+\.\d+ and onboard-product \d+\.\d+\.\d+ and flow-ops \d+\.\d+\.\d+ Flo does not know how to answer\. A factory admin can check this and run factory fleet upgrade\.$/;
  for (const [adopted, run, named] of [
    [null, silent, true],
    [[{ id: 'rules', version: '9.0.0' }], silent, true],
    [CURRENT, silent, false],
    [null, onlyRepo, false],
    [null, { state: 'FAILED', error: 'model unavailable' }, false],
  ] as const) {
    const { flow } = await finish(await setup('STARTING', adopted), run);
    assert.equal(flow.state, 'failed');
    assert.equal(cause.test(flow.failure!), named, flow.failure);
    assert.equal(/possible cause/.test(flow.failure!), named);
    assert.equal(flow.skillsUnread, undefined, 'said once');
  }
  // A run that is over when it starts is read in the same way.
  const s = await setup('DONE', null);
  s.fake.run.result = silent.result;
  assert.match((await s.runner.start({ product: s.product, authorization: s.auth, defaults: DEFAULTS })).failure!, cause);
});

test('DONE with only the repo: the repo is claimed, the run is failed and names what is missing', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: '```json\n{"onboarding": {"repo": "example-org/brand-new-notes", "repoExisted": false}}\n```' });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flo's run run-1 in the factory finished, but no board was created and sdlc.yaml was not committed for Brand New Notes. The repo example-org/brand-new-notes is recorded. Start Flo again to finish onboarding; each step is safe to repeat.");
  assert.deepEqual(product.repos, ['example-org/brand-new-notes']);
  assert.equal(product.sdlcCommit, undefined);
});

test('an answer that does not say whether the repo existed records nothing', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', board: 'example-org/projects/7', sdlcCommit: SHA } }) });
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /did not say whether example-org\/brand-new-notes existed before/);
  assert.deepEqual(product.repos, []);
});

test('DONE with the repo, board and commit: they are recorded and the run succeeded', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: GOOD });
  assert.equal(flow.state, 'succeeded');
  assert.equal(flow.progress, "Flo's run run-1 in the factory onboarded Brand New Notes: repo example-org/brand-new-notes, board example-org/projects/7, sdlc.yaml commit 0123456789ab. "
    + `Warning: an agent may be able to merge its own work. Flo did not say whether the default branch is protected.`);
  assert.deepEqual(product.repos, ['example-org/brand-new-notes']);
  assert.equal(product.board, 'example-org/projects/7');
  assert.equal(product.boardUrl, 'https://github.com/orgs/example-org/projects/7');
  assert.equal(product.sdlcCommit, SHA);
  assert.equal(product.appVisibility, undefined, 'the portal on a factory does not claim what Cody and Rev can see');
  // Checked again later, an onboarded product's run is left as it is.
  const again = await s.runner.refreshRun(product.flowRun!, s.auth, product);
  assert.equal(again, product.flowRun);
});

test('whether the default branch is protected is recorded on the product and said plainly', async () => {
  for (const [branchProtected, said] of [[true, /The default branch is protected\.$/], [false, /The default branch is not protected; Flo's answer says why\.$/]] as const) {
    const s = await setup();
    const { flow, product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', repoExisted: false, board: 'example-org/projects/7', sdlcCommit: SHA, branchProtected } }) });
    assert.equal(flow.state, 'succeeded', flow.failure);
    assert.match(flow.progress, said);
    assert.equal(product.branchProtected, branchProtected);
    const page = productPage({ company: 'Acme', principal: 'user:pat.po', isAdmin: false, product });
    assert.match(page, branchProtected ? /The default branch was protected/ : /Warning: The default branch was not protected when Flo set the repo up or was asked to protect it, so an agent may be able to merge its own work/);
  }
  const s = await setup();
  const { product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', repoExisted: false, board: 'example-org/projects/7', sdlcCommit: SHA, branchProtected: 'yes' } }) });
  assert.equal(product.branchProtected, undefined);
  assert.match(productPage({ company: 'Acme', principal: 'user:pat.po', isAdmin: false, product }), /role="alert">Warning: Nobody has confirmed that the default branch of every repo is protected/);
});

test('a board in another org than the plan is refused plainly, and nothing is recorded', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', repoExisted: false, board: 'other-org/projects/7', sdlcCommit: SHA } }) });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flo's run run-1 in the factory reported the board other-org/projects/7, but the board must be in example-org for Brand New Notes, so nothing was recorded. Start Flo again.");
  assert.deepEqual(product.repos, []);
});

test('a malformed commit is not accepted', async () => {
  const s = await setup();
  const { flow } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', repoExisted: false, board: 'example-org/projects/7', sdlcCommit: 'not-a-sha' } }) });
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /but sdlc\.yaml was not committed for Brand New Notes/);
});

test('a repo other than the planned one is refused plainly, naming both, and is not claimed', async () => {
  const s = await setup();
  const { flow, product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'example-org/someone-elses-repo', repoExisted: false, board: 'example-org/projects/7', sdlcCommit: SHA } }) });
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, "Flo's run run-1 in the factory reported the repo example-org/someone-elses-repo, but onboarding asked for example-org/brand-new-notes for Brand New Notes, so nothing was recorded. Start Flo again.");
  assert.deepEqual(product.repos, []);
  assert.equal(product.board, undefined);
});

test('the planned repo matches without case, and the plan is kept on the run record', async () => {
  const s = await setup();
  await s.registry.recordRepo(s.product.productId, { repoOwnership: proof('example-org/brand-new-notes') });
  const { flow, product } = await finish(s, { state: 'DONE', result: JSON.stringify({ onboarding: { repo: 'Example-Org/Brand-New-Notes', repoExisted: true, board: 'Example-Org/projects/7', sdlcCommit: SHA } }) });
  assert.equal(flow.state, 'succeeded', flow.failure);
  assert.deepEqual(flow.onboarding?.planned, { org: 'example-org', repo: 'example-org/brand-new-notes', boardTitle: 'Brand New Notes board' });
  assert.match(flow.progress, /repo Example-Org\/Brand-New-Notes \(it already existed; Flo did not create it\)/);
  assert.deepEqual(product.repos, ['Example-Org/Brand-New-Notes']);
});

test('a result longer than 2000 characters: the report is read from the whole result and kept, so the run succeeds and a re-check agrees', async () => {
  const s = await setup();
  const long = 'Step log. '.repeat(400) + GOOD;
  assert.ok(long.length > 2000);
  const { flow, product } = await finish(s, { state: 'DONE', result: long });
  assert.equal(flow.state, 'succeeded', flow.failure);
  assert.equal(flow.result!.length, 2000, 'the shown result is still cut');
  assert.equal(flow.onboarding?.report?.sdlcCommit, SHA);
  assert.equal(product.sdlcCommit, SHA);
  // An old succeeded record that only kept the cut result, but has the stored report, is re-checked from the report.
  const s2 = await setup();
  const stored: FlowRunRecord = { runId: 'run-9', state: 'succeeded', progress: 'x', result: long.slice(0, 2000), startedBy: 'user:pat.po', purpose: 'onboarding',
    onboarding: { planned: { org: 'example-org', repo: 'example-org/brand-new-notes', boardTitle: 'Brand New Notes board' }, report: flow.onboarding!.report! } };
  await s2.registry.recordFlowRun(s2.product.productId, stored);
  const saved = (await s2.registry.get(s2.product.productId))!;
  const again = await s2.runner.refreshRun(saved.flowRun!, s2.auth, saved);
  assert.equal(again.state, 'succeeded', again.failure);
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
  const legacy: FlowRunRecord = { runId: 'run-0', state: 'succeeded', progress: "Flo's run run-0 in the factory finished.", result: 'handled 1 turn(s)', startedBy: 'user:pat.po' };
  await s.registry.recordFlowRun(s.product.productId, legacy);
  const saved = (await s.registry.get(s.product.productId))!;
  const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
  assert.equal(flow.state, 'failed');
  assert.match(flow.failure!, /^Flo's run run-0 in the factory finished, but no repo was created/);
});

test('a map go run recorded on a brand-new product is never checked as onboarding', async () => {
  const s = await setup();
  const go: FlowRunRecord = { runId: 'run-5', state: 'succeeded', progress: 'done', result: 'Slice 1 demo ready.', startedBy: 'user:pat.po', purpose: 'map-handoff' };
  await s.registry.recordFlowRun(s.product.productId, go);
  const saved = (await s.registry.get(s.product.productId))!;
  assert.equal(needsOnboardingCheck(saved), false);
  assert.equal(await s.runner.refreshRun(saved.flowRun!, s.auth, saved), saved.flowRun);
  // A run with no purpose on a brand-new product that already has its repo is not checked either.
  const old: FlowRunRecord = { runId: 'run-6', state: 'succeeded', progress: 'done', startedBy: 'user:pat.po' };
  await s.registry.claimRepo(s.product.productId, 'example-org/brand-new-notes');
  await s.registry.recordFlowRun(s.product.productId, old);
  const withRepo = (await s.registry.get(s.product.productId))!;
  assert.equal(needsOnboardingCheck(withRepo), false);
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

test('fleet configuration that is not filled in: Flo is not woken and the run says what is missing', async () => {
  const s = await setup();
  const flow = await s.runner.start({ product: s.product, authorization: s.auth, defaults: { ...DEFAULTS, github_org: '' } });
  assert.equal(s.fake.wakes.length, 0);
  assert.equal(flow.state, 'failed');
  assert.equal(flow.failure, 'Flo was not started, because fleet configuration is missing github_org. Fill it in, then start Flo again.');
});

test('onboardingReport reads the last json block, a bare object, or an object result', () => {
  assert.deepEqual(onboardingReport(GOOD), { repo: 'example-org/brand-new-notes', board: 'example-org/projects/7', boardUrl: 'https://github.com/orgs/example-org/projects/7', sdlcCommit: SHA, repoExisted: false });
  assert.equal(onboardingReport({ onboarding: { repo: 'a/b', repoExisted: false } }).repo, 'a/b');
  assert.equal(onboardingReport('first ```json\n{"onboarding":{"repo":"a/old","repoExisted":false}}\n``` then ```json\n{"onboarding":{"repo":"a/new","repoExisted":false}}\n```').repo, 'a/new');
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

test('the owner go on a brand-new product starts a map-handoff run, which DONE leaves succeeded', async () => {
  const s = await setup();
  const go = await s.runner.takeOverApprovedMap({ product: s.product, mapId: 'epic-1', revision: 1, authorization: s.auth });
  assert.equal(go.purpose, 'map-handoff');
  s.fake.run = { runId: 'run-1', state: 'DONE', result: 'Slice 1 demo ready.' };
  const after = await s.runner.refreshRun(go, s.auth, s.product);
  assert.equal(after.state, 'succeeded');
});

test('an existing product: only a yes sends Flo the protection request, and what she reports about that repo is recorded', async () => {
  const yes = { repo: 'example-org/widget-shop', confirmedBy: 'user:pat.po', confirmedAt: '2026-12-27T00:00:00Z' };
  for (const [report, recorded, said] of [
    [{ repo: 'Example-Org/widget-shop', branchProtected: true }, true, /The default branch is protected\.$/],
    [{ repo: 'example-org/widget-shop', branchProtected: false }, false, /not protected; Flo's answer says why\.$/],
    [{ repo: 'example-org/another', branchProtected: true }, undefined, /Flo did not say whether/],
  ] as const) {
    const s = await setup();
    const product = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po', branchProtectionYes: yes });
    await s.registry.recordRepo(product.productId, { repoOwnership: proof(yes.repo) });
    Object.assign(product, await s.registry.get(product.productId));
    await s.runner.start({ product, authorization: s.auth, defaults: DEFAULTS });
    const input = s.fake.wakes[0]!.input;
    assert.deepEqual(input.branchProtection, { ...yes, ownership: { code_sha256: 'a'.repeat(64), issued_at: '2026-12-27T00:00:00.000Z', expires_at: '2026-12-28T00:00:00.000Z' } });
    assert.match(ONBOARD_SKILL, /wake holds branchProtection only when a person said yes in the Product Portal; then call protect_default_branch with its repo, confirmedBy[^\n]*change no other repo\. Without it, never call that tool/);
    assert.equal(input.onboarding, undefined);
    s.fake.run = { runId: 'run-1', state: 'DONE', result: JSON.stringify({ onboarding: report }) };
    const saved = (await s.registry.get(product.productId))!;
    const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
    assert.equal(flow.state, 'succeeded');
    assert.match(flow.progress, said);
    assert.equal((await s.registry.get(product.productId))!.branchProtected, recorded);
  }
  const s = await setup();
  const plain = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: ['example-org/widget-shop'], techLead: 'user:pat.po', pm: 'user:pat.po' });
  await s.runner.start({ product: plain, authorization: s.auth, defaults: DEFAULTS });
  assert.equal(s.fake.wakes[0]!.input.branchProtection, undefined);
  assert.doesNotMatch(s.fake.wakes[0]!.input.message, /protect_default_branch|said yes/);
});

test('the board of an existing product: asked for while none is known, recorded from what her tool said, and without one the run has failed with the reason', async () => {
  const wake = async (defaults: NewProductDefaults, more: object = {}) => {
    const s = await setup();
    const product = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' });
    await s.runner.start({ product: { ...product, ...more }, authorization: s.auth, defaults, askBoard: true });
    return { s, product, input: s.fake.wakes[0]!.input };
  };
  const { input } = await wake({ ...DEFAULTS, board_template_project: 'example-org/projects/2' });
  assert.deepEqual(Object.keys(input.boardSetup), ['repo', 'title', 'columns', 'template_project', 'product', 'registered']);
  assert.match(ONBOARD_SKILL, /call find_or_make_board with everything boardSetup holds, each value unchanged/);
  assert.deepEqual(input.boardSetup.product, { scope_id: 'widget-shop', name: 'Widget Shop', pm: 'user:pat.po', tech_lead: 'user:pat.po' });
  assert.ok(input.branchCheck && input.fleetWorkflows, 'the rest of what she looks at stays');
  // What only a new repo needs may be missing in the fleet configuration. With Jira she only reads.
  assert.equal((await wake({})).input.boardSetup.title, 'Widget Shop');
  assert.deepEqual((await wake({ ...DEFAULTS, backlog_tool: 'jira' })).input.boardSetup, { repo: SHOP, registered: true });
  assert.equal((await wake(DEFAULTS, { board: 'example-org/projects/3' })).input.boardSetup, undefined);
  assert.equal((await wake(DEFAULTS, { mainRepo: 'example-org/other', reposToProve: ['example-org/other'] })).input.boardSetup, undefined, 'the main repo is not the team\'s yet');

  const ready = { repo: SHOP, branch: 'main', state: 'ready', board: 'other-org/projects/3', boardUrl: 'https://github.com/orgs/other-org/projects/3', commit: SHA };
  for (const [said, board, failure] of [
    [ready, 'other-org/projects/3', undefined],
    [{ ...ready, repo: 'example-org/another' }, undefined, /did not say which board example-org\/widget-shop uses/],
    [{ ...ready, commit: 'not a commit' }, undefined, /did not say which board/],
    [{ repo: SHOP, state: 'failed', reason: 'sdlc.yaml names\nno board.' }, undefined, /^sdlc\.yaml names no board\.$/],
    [undefined, undefined, /did not say which board/],
  ] as const) {
    const { s, product } = await wake(DEFAULTS);
    s.fake.run = { runId: 'run-1', state: 'DONE', result: JSON.stringify({ onboarding: { branches: [{ repo: SHOP, protected: true }], boardSetup: said } }) };
    const saved = (await s.registry.get(product.productId))!;
    const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
    const now = (await s.registry.get(product.productId))!;
    assert.deepEqual([now.board, flow.state, now.branchLook?.protected], [board, board ? 'succeeded' : 'failed', true], 'what she saw of the branch is kept either way');
    if (failure) assert.match(flow.failure!, failure);
    else assert.deepEqual([now.boardUrl, now.sdlcCommit], [ready.boardUrl, SHA]);
  }
  // Her open pull request is kept with what it waits for, and the run is no failure. What she says next about the same one keeps the time.
  const { s, product } = await wake(DEFAULTS);
  const url = 'https://github.com/example-org/widget-shop/pull/4';
  const after = async (boardSetup: object) => {
    s.fake.run = { runId: 'run-1', state: 'DONE', result: JSON.stringify({ onboarding: { boardSetup } }) };
    const saved = (await s.registry.get(product.productId))!;
    const flow = await s.runner.refreshRun({ ...saved.flowRun!, state: 'running', onboarding: { boardFor: product.productId } }, s.auth, saved);
    return { state: flow.state, pull: (await s.registry.get(product.productId))!.boardPull };
  };
  const first = await after({ repo: SHOP, state: 'pull-request', url, waits: 'checks', reason: 'Its checks still run.' });
  assert.deepEqual([first.state, first.pull], ['succeeded', { url, waits: 'checks', why: 'Its checks still run.', since: first.pull!.since, looks: 0 }]);
  await s.registry.recordBoardPull(product.productId, { ...first.pull!, looks: 2, since: '2027-01-01T00:00:00.000Z' });
  const next = await after({ repo: SHOP, state: 'pull-request', url, waits: 'person', reason: 'The branch asks for an approval.' });
  assert.deepEqual(next.pull, { url, waits: 'person', why: 'The branch asks for an approval.', since: '2027-01-01T00:00:00.000Z', looks: 2 });
  const over = await after({ repo: SHOP, state: 'closed', url, reason: 'It was closed.' });
  // She looks at a closed one less often, so those looks are counted from when it was seen closed.
  assert.deepEqual([over.state, { ...over.pull!, since: '' }], ['succeeded', { ...next.pull, why: 'It was closed.', closed: true, looks: 0, since: '' }]);
  assert.notEqual(over.pull!.since, next.pull!.since);
  const open = await after({ repo: SHOP, state: 'pull-request', url, waits: 'person', reason: 'The branch asks for an approval.' });
  assert.deepEqual({ ...open.pull!, since: '' }, { ...next.pull!, looks: 0, since: '' }, 'reopened: looked at from the start');
  const lost = await after({ repo: SHOP, state: 'failed', reason: 'GitHub said no.' });
  assert.deepEqual([lost.state, lost.pull], ['failed', undefined]);
});

test('Flo may merge sdlc.yaml only where an admin of the repo connected the product', async () => {
  const s = await setup();
  const product = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' });
  const proof = { repo: SHOP, provenBy: 'user:pat', githubLogin: 'pat', issue: 1, provenAt: 'x', codeSha256: 'x', issuedAt: 'x', expiresAt: 'x', toldBoard: true as const };
  const setUp = { repo: SHOP, by: 'user:pat', at: 'x', createdNow: false, apps: [], toldBoard: true as const };
  // From before the portal said what Flo does in the repo: a person merges.
  const { toldBoard: _, ...oldProof } = proof, { toldBoard: __, ...oldSetUp } = setUp;
  for (const [more, may] of [
    [{}, undefined], [{ repoOwnership: proof }, true], [{ repoOwnership: { ...proof, permission: 'write' } }, undefined],
    [{ repoSetups: [setUp] }, true], [{ repoSetups: [{ ...setUp, refused: 'not_repo_admin' }] }, undefined], [{ repoSetups: [{ ...setUp, repo: 'example-org/else' }] }, undefined],
    [{ repoOwnership: oldProof }, undefined], [{ repoSetups: [oldSetUp] }, undefined], [{ repoOwnership: oldProof, repoSetups: [oldSetUp, setUp] }, true],
  ] as const) {
    await s.runner.start({ product: { ...product, ...more } as Product, authorization: s.auth, defaults: DEFAULTS, askBoard: true });
    assert.equal(s.fake.wakes.at(-1)!.input.boardSetup.admin_connected, may, JSON.stringify(more));
  }
});

test('only a start that asks for a board needs the skills that can find one', async () => {
  const s = await setup('STARTING', [{ id: 'rules', version: '0.4.15' }, { id: 'onboard-product', version: '0.6.7' }, { id: 'flow-ops', version: '9.0.0' }]);
  const product = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' });
  const old = await s.runner.start({ product, authorization: s.auth, defaults: DEFAULTS, askBoard: true });
  assert.match(old.failure!, /onboard-product 0\.6\.7 \(needs 0\.6\.8\)/);
  assert.equal((await s.runner.start({ product, authorization: s.auth, defaults: DEFAULTS })).state, 'running');
});

const SHOP = 'example-org/widget-shop', SHOP_API = 'example-org/widget-api';
const show = (product: Product) => productPage({ company: 'Acme', principal: 'user:pat.po', isAdmin: false, product });
const saw = (...branches: unknown[]) => JSON.stringify({ onboarding: { branches } });

test('existing repos nobody asked to protect: Flo looks at each, a gap gets a clear warning, and work carries on', async () => {
  const safe = { repo: 'Example-Org/widget-shop', protected: true }, api = { repo: SHOP_API, protected: true };
  for (const [result, recorded, said, page] of [
    [saw(safe, api), true, /finished\. The default branch of example-org\/widget-shop and example-org\/widget-api is protected\.$/, /<p class="branch-protection">The default branch of every repo was protected/],
    [saw(safe, { ...api, protected: false }), false, /Warning: an agent could merge its own work\. The default branch of example-org\/widget-api is not protected; Flo's answer says why\.$/, /role="alert">Warning: The default branch of example-org\/widget-api was not protected when Flo last reported, on \d{4}-\d\d-\d\d, so an agent could merge its own work\. Work carries on\./],
    [saw(safe, { ...api, protected: null, reason: 'older' }), null, /Warning: an agent may be able to merge its own work\. Flo did not say whether the default branch of example-org\/widget-api/, /role="alert">Warning: Nobody has confirmed/],
    [saw(safe, { repo: 'example-org/another', protected: true }), null, /may be able to merge its own work/, /role="alert">Warning: Nobody has confirmed/],
    [saw(safe, { ...api, protected: 'yes' }), null, /may be able to merge its own work/, /role="alert">Warning: Nobody has confirmed/],
    ['Looked around.', null, /may be able to merge its own work/, /role="alert">Warning: Nobody has confirmed/],
  ] as const) {
    for (const atOnce of [false, true]) {
      const s = await setup(atOnce ? 'DONE' : 'STARTING');
      s.fake.run = { runId: 'run-1', state: atOnce ? 'DONE' : 'WORKING', result };
      const product = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP, SHOP_API], techLead: 'user:pat.po', pm: 'user:pat.po' }, 2);
      assert.match(show(product), /Warning: Nobody has confirmed/, 'before anyone looked');
      await s.runner.start({ product, authorization: s.auth, defaults: DEFAULTS });
      assert.deepEqual(s.fake.wakes[0]!.input.branchCheck, { repos: [SHOP, SHOP_API] });
      assert.match(ONBOARD_SKILL, /holds branchCheck asks [^\n]*call check_default_branches with its repos/);
      s.fake.run = { runId: 'run-1', state: 'DONE', result };
      const saved = (await s.registry.get(product.productId))!;
      const flow = await s.runner.refreshRun(saved.flowRun!, s.auth, saved);
      assert.equal(flow.state, 'succeeded', flow.failure);
      assert.match(flow.progress, said);
      const now = (await s.registry.get(product.productId))!;
      assert.deepEqual([now.branchLook!.protected, now.branchLook!.repos], [recorded, [SHOP, SHOP_API]]);
      assert.equal(now.branchProtected, undefined, 'a look settles no request to protect');
      assert.match(show(now), page);
      assert.match(show({ ...now, repos: [...now.repos, 'example-org/new'] }), /Nobody has confirmed that the default branch of [^.]*example-org\/new is protected/, 'a repo added since was not looked at');
    }
  }
});

test('Flo looks again at every go on a map: a fixed repo loses its warning, an opened one gets it, and an old answer is not kept', async () => {
  for (const atOnce of [false, true]) {
    const s = await setup(atOnce ? 'DONE' : 'STARTING');
    const { productId } = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' });
    await s.registry.recordBranchProtection(productId, false);
    for (const [revision, protectedNow, page] of [[1, true, /The default branch was protected/], [2, false, /Warning: The default branch was not protected when Flo last reported, on .* could merge its own work/], [3, true, /was protected/], [4, null, /Warning: Nobody has confirmed/]] as const) {
      s.fake.run = { runId: 'run-1', state: 'DONE', result: saw({ repo: SHOP, protected: protectedNow }) };
      const go = await s.runner.takeOverApprovedMap({ product: (await s.registry.get(productId))!, mapId: 'epic-1', revision, authorization: s.auth });
      assert.deepEqual(s.fake.wakes.at(-1)!.input.branchCheck, { repos: [SHOP] });
      // The portal reads a go's run without naming the product.
      const done = await s.runner.refreshRun(go, s.auth);
      assert.deepEqual([done.state, done.purpose], ['succeeded', 'map-handoff'], done.failure);
      assert.match(show((await s.registry.get(productId))!), page);
    }
  }
});

test('a go that fails keeps what Flo saw, and without an answer an earlier one no longer counts', async () => {
  for (const [result, page] of [[saw({ repo: SHOP, protected: false }), /was not protected when Flo last reported/], [undefined, /Nobody has confirmed/]] as const) {
    const s = await setup();
    const { productId } = await s.registry.register({ name: 'Widget Shop', kind: 'existing', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' });
    await s.registry.recordBranchLook(productId, { protected: true, repos: [SHOP], at: '2026-12-01T00:00:00.000Z' });
    assert.match(show((await s.registry.get(productId))!), /was protected when Flo last reported, on 2026-12-01/);
    const go = await s.runner.takeOverApprovedMap({ product: (await s.registry.get(productId))!, mapId: 'epic-1', revision: 1, authorization: s.auth });
    s.fake.run = { runId: 'run-1', state: 'FAILED', error: 'out of budget', ...(result ? { result } : {}) };
    const done = await s.runner.refreshRun(go, s.auth);
    assert.deepEqual([done.state, done.failure], ['failed', 'out of budget']);
    assert.match(show((await s.registry.get(productId))!), page);
  }
});

test('a repo added to a brand-new product: Flo is told of that one only, and the others stay as they are known', async () => {
  const s = await setup();
  const { product } = await finish(s, { state: 'DONE', result: '```json\n' + JSON.stringify({ onboarding: { repo: 'example-org/brand-new-notes', board: 'example-org/projects/7', sdlcCommit: SHA, repoExisted: false, branchProtected: true } }) + '\n```' });
  assert.equal(product.branchProtected, true);
  const id = product.productId;
  await s.registry.recordRepo(id, { reposToProve: [SHOP_API] });
  const added = await s.registry.claimAdminRepo(id, SHOP_API);
  assert.match(show(added), /Warning: Nobody has confirmed that the default branch of example-org\/widget-api is protected/, 'nobody looked at it, and the other one is not named');
  // The naming rule changed since.
  const started = await s.runner.start({ product: added, authorization: s.auth, defaults: { ...DEFAULTS, repo_name_rule: 'app-{scope_id}' } });
  const input = s.fake.wakes.at(-1)!.input as Record<string, any>;
  assert.deepEqual([input.onboarding, input.branchCheck, input.product.repos], [undefined, { repos: [SHOP_API] }, ['example-org/brand-new-notes', SHOP_API]]);
  assert.match(input.message, /added example-org\/widget-api to the product Brand New Notes/);
  assert.equal(input.fleetWorkflows.repo, 'example-org/brand-new-notes');
  s.fake.run = { runId: 'run-1', state: 'DONE', result: saw({ repo: SHOP_API, protected: false }) };
  const flow = await s.runner.refreshRun(started, s.auth, (await s.registry.get(id))!);
  assert.equal(flow.state, 'succeeded', flow.failure);
  const now = (await s.registry.get(id))!;
  assert.deepEqual([now.repos, now.floToTell, now.branchLook!.open, now.branchLook!.unknown], [['example-org/brand-new-notes', SHOP_API], undefined, [SHOP_API], []]);
  assert.match(show(now), /Warning: The default branch of example-org\/widget-api was not protected when Flo last reported/);
});

test('a brand-new product whose setup stopped goes on with the repo it has, whatever the settings would name it today', async () => {
  const s = await setup();
  const { product } = await finish(s, { state: 'DONE', result: '```json\n{"onboarding":{"repo":"example-org/brand-new-notes","repoExisted":false}}\n```' });
  assert.deepEqual([product.repos, product.flowRun!.state], [['example-org/brand-new-notes'], 'failed']);
  await s.runner.start({ product, authorization: s.auth, defaults: { ...DEFAULTS, github_org: 'example-two', repo_name_rule: 'app-{scope_id}' } });
  assert.equal((s.fake.wakes.at(-1)!.input as Record<string, any>).onboarding.repo, 'example-org/brand-new-notes');
});

test('a repo added to a product of no kind is looked at too, and the main repo gets its job files', async () => {
  const s = await setup();
  const { productId } = await s.registry.register({ name: 'Widget Shop', repos: [SHOP], techLead: 'user:pat.po', pm: 'user:pat.po' } as never);
  await s.registry.recordRepo(productId, { reposToProve: [SHOP_API] });
  await s.runner.start({ product: await s.registry.claimAdminRepo(productId, SHOP_API), authorization: s.auth, defaults: DEFAULTS });
  const input = s.fake.wakes[0]!.input as Record<string, any>;
  assert.deepEqual([input.branchCheck, input.fleetWorkflows], [{ repos: [SHOP_API] }, { repo: SHOP, registered: true }]);
});

test('a product with no repo yet has nothing to warn about', async () => {
  const s = await setup();
  assert.doesNotMatch(productPage({ company: 'Acme', principal: 'user:pat.po', isAdmin: false, product: s.product }), /branch-protection/);
});
