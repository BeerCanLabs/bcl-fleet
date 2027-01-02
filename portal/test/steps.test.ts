// The list of what is left (docs/whats-left.md): each stage of fleet setup and of a product, and what is said when
// something cannot be seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fleetSteps, productSteps, settingsBody, type FleetFacts, type ProductFacts, type Step } from '../src/setup/steps.ts';
import { CALLS } from '../src/calls.ts';
import { productPage } from '../src/ui/intake.ts';
import { fieldsOf } from '../src/openapi.ts';
import type { FleetAppRow } from '../src/setup/factory-readiness.ts';
import type { AgentApproval, ApprovalList } from '../../installer/src/approvals.ts';
import type { SetupApprovalView } from '../src/setup/product-teams.ts';

const ROLES = [['flow', 'Flo'], ['archie', 'Archie'], ['cody', 'Cody'], ['rev', 'Rev'], ['tessa', 'Tessa'], ['thanos', 'Thanos']] as const;
const rows = (state: FleetAppRow['state'], but: Partial<Record<string, Partial<FleetAppRow>>> = {}): { rows: FleetAppRow[] } =>
  ({ rows: ROLES.map(([role, name]) => ({ role, name, id: `acme-${role}`, state, detail: '', ...but[role] })) });
const approval = (more: Partial<SetupApprovalView> = {}): SetupApprovalView => ({ state: 'approved', message: '', perDay: 20, missing: [], cody: true, agents: [], ...more });
const list = (more: Partial<ApprovalList> = {}): ApprovalList => ({ id: 'abc123', factory: 'https://f.example', company: 'acme', fleetVersion: '1.0.0', catalog: [], agents: [], waits: [], ...more });
const cody: AgentApproval = { agent: 'acme-cody', name: 'Cody', skills: [], permissions: [{ system: 'github', method: 'GET', path: '/a', hold: false }], portal: [], systems: ['github'], helpers: [], wakes: [] };
const READY = [{ id: 'agents', label: '', state: 'ready' as const, detail: '' }, { id: 'thanos', label: '', state: 'ready' as const, detail: '' }];
const ENV = { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:thanos/aws' };
const all: FleetFacts = {
  base: 'https://f.example/fleet', agents: 'there', toApprove: { list: list() }, org: 'acme', apps: rows('installed'), canCreateApps: true, readiness: READY,
  settings: { company_name: 'Acme', cloud: { target: 'aws' } }, missing: [], testProduct: { environment: ENV }, prefill: null, approval: approval(),
};
const agentsItem = (more: object) => [{ id: 'agents', label: '', state: 'not-ready' as const, detail: 'Flo: no model.', ...more }, READY[1]!];
const states = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.id, s.state]));
const at = (steps: Step[], id: string) => steps.find((s) => s.id === id)!;
function check(steps: Step[]): Step[] {
  assert.ok(steps.filter((s) => s.state === 'next').length <= 1, 'one step is next');
  for (const s of steps) {
    if (s.state === 'done' || s.state === 'working') assert.deepEqual([s.call, s.link, s.click], [undefined, undefined, undefined], `${s.id} has nothing to do`);
    else assert.ok(s.call || (s.link && s.click), `${s.id} has a call, or a link with what to click`);
    assert.equal(Boolean(s.why), s.state === 'blocked' || s.state === 'working', `${s.id} says why when it is blocked or working, and only then`);
    assert.equal(Number(s.waitSeconds) > 0, s.state === 'working', `${s.id} says how long to wait when something is working, and only then`);
    assert.ok(!('after' in s));
    // An approval by an AI always carries the word that the person told it to.
    if (s.call && s.ai === 'when told') assert.ok('toldByPerson' in s.call.body, s.id);
    if (s.ai === 'person only' && s.state !== 'done' && s.state !== 'working') assert.ok(s.link, s.id);
    if (s.state === 'blocked' && !s.call) assert.equal(s.ai, 'person only', `${s.id}: there is nothing an AI could send`);
  }
  return steps;
}
const fleet = (f: Partial<FleetFacts> = {}) => check(fleetSteps({ ...all, ...f }));

test('fleet setup: the seven steps in order, all done', () => {
  assert.deepEqual(states(fleet()), { 'install-fleet': 'done', 'create-github-apps': 'done', 'install-github-apps': 'done', 'choose-models': 'done', 'connect-cloud': 'done', 'choose-defaults': 'done', 'approve-setup': 'done' });
});

test('fleet setup from nothing: first the install, then the defaults that the apps need, then the apps', () => {
  const none = fleet({ agents: { problem: 'Flo is not installed yet.', missing: true }, org: '', apps: null, missing: [{ key: 'new_product.github_org', label: 'GitHub organization' }], testProduct: null, approval: approval({ state: 'none' }) });
  assert.deepEqual(Object.values(states(none)), ['next', 'later', 'later', 'later', 'done', 'later', 'later']);
  assert.match(at(none, 'install-fleet').link!, /docs\/it\/install\.md$/);
  // Installed, but no organization saved: the apps cannot be created anywhere, so the defaults come first.
  const noOrg = fleet({ org: '', apps: null, missing: [{ key: 'new_product.github_org', label: 'GitHub organization' }], readiness: agentsItem({ needs: ['model'] }).map((r) => (r.id === 'thanos' ? { ...r, state: 'not-configured' as const } : r)), testProduct: null, approval: approval({ state: 'none' }) });
  assert.deepEqual([at(noOrg, 'create-github-apps').state, at(noOrg, 'connect-cloud').state], ['later', 'later']);
  assert.equal(noOrg.filter((s) => s.state === 'next')[0]!.id, 'choose-models');
  assert.deepEqual(at(noOrg, 'choose-defaults').call!.body, { company_name: 'Acme', cloud: { target: 'aws' }, new_product: { github_org: '<GitHub organization>' }, toldByPerson: '<what the person told you to approve, in their words>' });
});

test('the GitHub Apps: only a person creates and installs them, and each one that is left is named', () => {
  const create = at(fleet({ apps: rows('installed', { rev: { state: 'no-app' }, thanos: { state: 'no-app' } }) }), 'create-github-apps');
  assert.deepEqual([create.state, create.ai, create.who, create.link], ['next', 'person only', 'GitHub owner', 'https://f.example/fleet/ui/setup?apps=1']);
  assert.match(create.click!, /for Rev and Thanos/);
  const install = at(fleet({ apps: rows('installed', { cody: { state: 'not-installed', installUrl: 'https://github.com/apps/x/installations/new' }, rev: { state: 'not-installed' } }) }), 'install-github-apps');
  assert.deepEqual([install.state, install.link], ['next', 'https://github.com/apps/x/installations/new']);
  assert.match(install.click!, /^Choose acme\. Choose "Only select repositories" and pick the repos the fleet works on, never "All repositories"\. Then press Install\./);
  assert.match(install.click!, /This is Cody's app\. Then do the same for Rev/);
  const short = at(fleet({ apps: rows('installed', { flow: { state: 'missing-permissions', detail: 'Add Issues.' } }) }), 'install-github-apps');
  assert.deepEqual([short.state, short.click], ['next', 'Add Issues.']);
  assert.match(at(fleet({ canCreateApps: false, apps: rows('no-app') }), 'create-github-apps').why!, /does not know its own public address/);
});

test('what cannot be seen is said, and never counted as done or as missing', () => {
  const unread = fleet({ agents: { problem: 'The factory did not answer.' }, apps: null, readiness: [{ ...READY[0]!, state: 'not-checked' }, { ...READY[1]!, state: 'not-checked', detail: 'Later.' }], approval: null });
  for (const id of ['install-fleet', 'create-github-apps', 'choose-models', 'connect-cloud', 'approve-setup']) assert.equal(at(unread, id).state, 'blocked', id);
  assert.equal(at(unread, 'install-fleet').why, 'The factory did not answer.');
  const app = fleet({ apps: rows('installed', { rev: { state: 'unknown', detail: 'The factory did not let you see its GitHub App.' } }) });
  assert.match(at(app, 'create-github-apps').why!, /can't see the GitHub App of Rev\. The factory did not let you see/);
  assert.equal(at(app, 'install-github-apps').state, 'blocked');
  const none = fleet({ noFactory: 'No factory.' });
  assert.equal(at(none, 'approve-setup').why, 'No factory.');
});

test('budget before models, an unapproved action, and an agent that cannot run', () => {
  const budget = at(fleet({ readiness: agentsItem({ needs: ['budget', 'model'] }) }), 'choose-models');
  assert.deepEqual([budget.state, budget.call!.path], ['next', '/portal-api/fleet-budget']);
  assert.equal(at(fleet({ readiness: agentsItem({ needs: ['model'] }) }), 'choose-models').call!.path, '/portal-api/fleet-models');
  const none = at(fleet({ readiness: agentsItem({ needs: ['model'] }), noModels: 'The factory offers no model yet.' }), 'choose-models');
  assert.deepEqual([none.state, none.why], ['blocked', 'The factory offers no model yet.']);
  const actions = at(fleet({ readiness: agentsItem({ actions: true }), toApprove: { list: list({ agents: [cody], waits: [{ kind: 'upgrade', text: 'the factory does not have x 1.0.0 yet' }] }) } }), 'install-fleet');
  assert.deepEqual([actions.state, actions.ai, actions.link], ['next', 'when told', 'https://f.example/fleet/ui/setup/approvals']);
  assert.deepEqual(actions.call, { method: 'POST', path: '/portal-api/fleet-approvals', body: { list: 'abc123', toldByPerson: '<what the person told you to approve, in their words>' } });
  assert.equal(at(fleet({ readiness: agentsItem({}) }), 'install-fleet').state, 'blocked');
});

test('what is not ready to approve: an upgrade comes first, a check or a stranger is waited for, and what is not the fleet\'s stops nothing', () => {
  const step = (waits: ApprovalList['waits'], f: Partial<FleetFacts> = {}) => at(fleet({ toApprove: { list: list({ waits }) }, ...f }), 'install-fleet');
  const upgrade = step([{ kind: 'upgrade', text: 'the factory does not have x 1.0.0 yet' }]);
  assert.deepEqual([upgrade.state, upgrade.call, upgrade.click], ['next', undefined, 'the factory does not have x 1.0.0 yet. Run fleet upgrade, then fleet approve.']);
  assert.match(step([{ kind: 'later', text: 'the factory still checks x 1.0.0' }]).why!, /still checks x 1\.0\.0\. Ask for the list again/);
  assert.match(step([{ kind: 'look', text: 'x is another package' }]).why!, /A factory admin looks at it/);
  assert.equal(step([{ kind: 'other', text: 'something else' }]).state, 'done');
  assert.equal(at(fleet({ toApprove: { problem: 'The portal can\'t see what is to approve.' } }), 'install-fleet').why, 'The portal can\'t see what is to approve.');
});

test('the cloud account: the test product, its environment, then whether Thanos can use it', () => {
  const thanos = (state: 'not-configured' | 'not-reachable' | 'not-checked') => [READY[0]!, { id: 'thanos', label: '', state, detail: 'Role not found.' }];
  const cloud = (f: Partial<FleetFacts>) => at(fleet(f), 'connect-cloud');
  assert.deepEqual([cloud({ testProduct: null, readiness: thanos('not-configured') }).call!.path, cloud({ testProduct: null, readiness: thanos('not-configured') }).state], ['/portal-api/fleet-test-product', 'next']);
  const record = cloud({ testProduct: { environment: null }, readiness: thanos('not-configured'), prefill: { cloud: 'gcp', region: 'europe-west1', environment: 'test' } });
  assert.deepEqual([record.call!.method, record.call!.path, record.call!.body.cloud, record.call!.body.region], ['PUT', '/portal-api/thanos-environments/fleet-test-product', 'gcp', 'europe-west1']);
  assert.ok(!('allowedFrom' in record.call!.body), 'only an app on AWS needs it');
  assert.deepEqual([cloud({ readiness: thanos('not-reachable') }).state, cloud({ readiness: thanos('not-checked') }).state], ['blocked', 'blocked']);
  // Both calls are a fleet admin's (access-policy.ts and the address itself).
  for (const f of [{ testProduct: null }, { testProduct: { environment: null } }, {}]) assert.equal(cloud({ ...f, readiness: thanos('not-configured') }).who, 'fleet admin');
});

test('the cloud account: what the record misses is named by its field, with what is recorded already, before anything else', () => {
  const thanos = [READY[0]!, { id: 'thanos', label: '', state: 'not-configured' as const, detail: '' }];
  const needs = at(fleet({ readiness: thanos, testProduct: { environment: ENV, needs: { text: 'Send them as allowedFrom.', fields: { allowedFrom: ['<an address>'] } }, off: 'not answered' } }), 'connect-cloud');
  assert.deepEqual([needs.state, needs.click, needs.call!.method], ['next', 'Send them as allowedFrom.', 'PUT']);
  assert.match(needs.title, /allowedFrom is missing/);
  const { toldByPerson: _, ...body } = needs.call!.body;
  assert.deepEqual(body, { ...ENV, allowedFrom: ['<an address>'] });
  // Then whether Thanos may create at all: open while nobody answered, and somebody's no is not asked again.
  const off = (deploys: string) => at(fleet({ readiness: thanos, settings: { company_name: 'Acme', thanos: { deploys } }, testProduct: { environment: ENV, off: 'he is not allowed to.' } }), 'connect-cloud');
  assert.deepEqual([off('').state, off('').call!.path, (off('').call!.body.thanos as { deploys: string }).deploys.slice(0, 11), off('').call!.body.company_name], ['next', '/portal-api/fleet-settings', '<yes or no:', 'Acme']);
  assert.deepEqual([off('no').state, off('no').why], ['blocked', 'Thanos may not create anything for the test product: he is not allowed to.']);
  assert.deepEqual([off('no').call!.method, off('no').call!.path, off('yes').call!.path], ['PUT', '/portal-api/fleet-settings', '/portal-api/thanos-environments/fleet-test-product']);
});

test('the test product whose repo name is taken: another name, not the same start again; and one that is held up has no call', () => {
  const s = at(fleet({ testProduct: { environment: ENV, setup: { state: 'failed', why: 'A repo named acme/fleet-test-product already exists.' }, question: { kind: 'exists', repo: 'acme/fleet-test-product' } } }), 'connect-cloud');
  assert.deepEqual([s.state, s.call], ['next', { method: 'POST', path: '/portal-api/products/fleet-test-product/repo', body: { action: 'rename', repoName: '<another name for the repo>' } }]);
  assert.match(s.title, /acme\/fleet-test-product is taken/);
  assert.match(s.click!, /already exists\. Choose another name, or show/);
  const held = at(fleet({ testProduct: { environment: ENV, setup: { state: 'held', why: 'No budget.' } } }), 'connect-cloud');
  assert.deepEqual([held.state, held.call, held.ai], ['blocked', undefined, 'person only']);
});

test('the cloud account: a credential only Thanos\'s own runs get is judged by what he reports', () => {
  const at2 = (cloudReport: 'none' | 'working' | 'failed') => at(fleet({ readiness: [READY[0]!, { id: 'thanos', label: '', state: 'not-checked', detail: 'As he reports.', cloudReport }] }), 'connect-cloud');
  assert.deepEqual([at2('none').state, at2('none').why], ['blocked', 'As he reports.']);
  assert.deepEqual([at2('failed').state, at2('failed').why], ['blocked', 'As he reports.']);
  // Nobody asked him yet: only a person can write to him. After a failure the call can name another account.
  const chat = 'https://f.example/?view=workbench&agent=acme-thanos';
  const asked = (cloudReport: 'none' | 'failed') => at(fleet({ thanosChat: chat, readiness: [READY[0]!, { id: 'thanos', label: '', state: 'not-checked', detail: 'As he reports.', cloudReport }] }), 'connect-cloud');
  assert.deepEqual([asked('none').ai, asked('none').call, asked('none').link], ['person only', undefined, chat]);
  assert.match(asked('none').click!, /^Write to Thanos there: "Create the environment .* of fleet-test-product\."$/);
  assert.deepEqual([asked('failed').ai, asked('failed').call?.method], ['when told', 'PUT']);
  assert.deepEqual([at2('working').state, at2('working').why, at2('working').waitSeconds], ['working', 'As he reports.', 120]);
});

test('the GitHub sign-in of product teams: last, left out where the factory has none, a call first and then a person', () => {
  const sign = (more: object, f: Partial<FleetFacts> = {}) => fleet({ readiness: [...READY, { id: 'github-sign-in', label: '', state: 'not-ready', detail: 'Not ready.', ...more }], ...f });
  assert.equal(fleet().some((s) => s.id === 'github-sign-in'), false);
  const allow = sign({ canAllow: true, steps: [{ text: 'Allow it.' }, { text: 'Then the secret.', links: [{ label: 'x', url: 'https://github.com/x' }] }] });
  assert.equal(allow.at(-1)!.id, 'github-sign-in');
  assert.deepEqual([allow.at(-1)!.state, allow.at(-1)!.who, allow.at(-1)!.ai, allow.at(-1)!.call], ['next', 'fleet admin', 'when told', { method: 'POST', path: '/portal-api/github-sign-in', body: { toldByPerson: '<what the person told you to approve, in their words>' } }]);
  const secret = sign({ steps: [{ text: 'Generate a client secret.', links: [{ label: 'Open the app', url: 'https://github.com/x' }, { label: 'Open Systems', url: 'https://f.example/?view=systems' }] }] }).at(-1)!;
  assert.deepEqual([secret.state, secret.who, secret.ai, secret.call, secret.link, secret.click], ['next', 'fleet admin', 'person only', undefined, 'https://github.com/x', 'Generate a client secret.\nYou have to be an owner of acme on GitHub for the secret, and a factory admin for "Set client".\nOpen Systems: https://f.example/?view=systems']);
  const permission = sign({ steps: [], permissions: [{ text: 'Add two permissions.', links: [{ label: 'x', url: 'https://github.com/p' }] }] }).at(-1)!;
  assert.deepEqual([permission.who, permission.link, permission.click], ['GitHub owner', 'https://github.com/p', 'Add two permissions.']);
  assert.deepEqual([sign({ state: 'not-checked' }).at(-1)!.state, sign({ state: 'not-checked' }).at(-1)!.why, sign({ state: 'ready' }).at(-1)!.state], ['blocked', 'Not ready.', 'done']);
  // It waits for the apps, and hides no other open step.
  const early = sign({ canAllow: true }, { apps: rows('installed', { rev: { state: 'not-installed' } }) });
  assert.deepEqual([at(early, 'install-github-apps').state, early.at(-1)!.state], ['next', 'later']);
  assert.equal(at(sign({ canAllow: true }, { approval: approval({ state: 'none' }) }), 'approve-setup').state, 'next');
});

test('apps that may use every repo: an open step for a GitHub owner, the last one, that holds up no other', () => {
  assert.equal(fleet({ apps: rows('installed', { rev: { selection: 'selected' } }) }).some((s) => s.id === 'limit-github-apps'), false);
  const wide = { apps: rows('installed', { flow: { selection: 'all', settingsUrl: 'https://github.com/organizations/acme/settings/installations/7' }, rev: { selection: 'all', settingsUrl: 'https://github.com/organizations/acme/settings/installations/8' } }) };
  const steps = fleet(wide);
  const s = steps.at(-1)!;
  assert.deepEqual([s.id, s.state, s.who, s.ai, s.link], ['limit-github-apps', 'next', 'GitHub owner', 'person only', 'https://github.com/organizations/acme/settings/installations/7']);
  assert.match(s.title, /Flo and Rev may use all repositories of acme/);
  assert.match(s.click!, /Choose "Only select repositories".*\nThen the same for Rev: https:\/\/github\.com\/organizations\/acme\/settings\/installations\/8/);
  assert.equal(at(steps, 'install-github-apps').state, 'done');
  const more = fleet({ ...wide, readiness: [...READY, { id: 'github-sign-in', label: '', state: 'not-ready', detail: '', canAllow: true }] });
  assert.deepEqual([at(more, 'github-sign-in').state, more.at(-1)!.state], ['next', 'later']);
});

test('letting the portal wake Flo is a step: the call when it can be set, else why not', () => {
  const wake = (more: object) => at(fleet({ readiness: [...READY, { id: 'flow-hook', label: '', state: 'not-ready', detail: 'Not ready.', ...more }] }), 'let-portal-wake-flo');
  assert.deepEqual([wake({ canAllow: true }).state, wake({ canAllow: true }).ai, wake({ canAllow: true }).call], ['next', 'when told', { method: 'POST', path: '/portal-api/flow-hook', body: { toldByPerson: '<what the person told you to approve, in their words>' } }]);
  assert.deepEqual([wake({}).state, wake({}).why, wake({ state: 'ready' }).state, wake({ state: 'not-checked' }).state], ['blocked', 'Not ready.', 'done', 'blocked']);
});

test('approval: not given, paused, a product without a team, an old factory', () => {
  const of = (v: Partial<SetupApprovalView>) => at(fleet({ approval: approval(v) }), 'approve-setup');
  assert.deepEqual([of({ state: 'none' }).state, of({ state: 'none' }).call], ['next', { method: 'PUT', path: '/portal-api/setup-approval', body: { perDay: 20, toldByPerson: '<what the person told you to approve, in their words>' } }]);
  assert.deepEqual([of({ pausedSince: '2026-12-30T10:00:00Z' }).state, of({ pausedSince: '2026-12-30T10:00:00Z' }).call!.path], ['next', '/portal-api/setup-approval/resume']);
  const more = of({ missing: ['Shop has no team on the factory yet', 'Flo and Archie do not remember their products yet'] });
  assert.deepEqual([more.state, more.title, more.click], ['next', 'Approve setup once more, to finish what is left', 'Shop has no team on the factory yet. Flo and Archie do not remember their products yet. Press Approve once more.']);
  assert.equal(of({ missing: ['Shop has no team on the factory yet'], later: true }).state, 'done', 'the approval is there, and the portal finishes it');
  assert.equal(of({ missing: ['Shop'], going: { done: 0, total: 1 } }).state, 'done');
  assert.deepEqual([of({ state: 'too-old', message: 'Update the factory.' }).state, of({ state: 'too-old', message: 'Update the factory.' }).why], ['blocked', 'Update the factory.']);
});

test('the settings are sent back as they are, with a mark at what is missing', () => {
  const settings = { company_name: '', cloud: { region: 'x' } };
  assert.deepEqual(settingsBody(settings, [{ key: 'company_name', label: 'Company' }, { key: 'cloud.target', label: 'Cloud' }]), { company_name: '<Company>', cloud: { region: 'x', target: '<Cloud>' } });
  assert.equal(settings.company_name, '', 'and not changed');
});

// ---- A product.

const agents = ROLES.map(([, name]) => ({ name, state: 'on' as const }));
const shop: ProductFacts = {
  base: 'https://f.example/fleet', product: { productId: 'widget-shop', name: 'Widget Shop', kind: 'existing', repos: ['acme/shop'] },
  github: { repos: [{ repo: 'acme/shop', registered: true, agents }], mayAddRepo: true, floWorking: false }, question: null, idea: { state: 'none' }, maps: [],
};
const product = (f: Partial<ProductFacts> = {}) => check(productSteps({ ...shop, ...f }));
const map = (more: object = {}) => ({ mapId: 'epic-1', title: 'Checkout', revision: 3, approved: false, go: false, ...more });

test('a product: connected, then PRD, map and go, one after the other', () => {
  assert.deepEqual(Object.values(states(product())), ['done', 'done', 'done', 'next', 'later', 'later']);
  const prd = at(product(), 'send-prd');
  assert.deepEqual([prd.ai, prd.call!.path], ['may', '/portal-api/products/widget-shop/prd']);
  const drawing = product({ idea: { state: 'working' } });
  assert.deepEqual([at(drawing, 'send-prd').state, at(drawing, 'approve-map').state, at(drawing, 'approve-map').why], ['done', 'working', 'Archie is drawing the map. That takes some minutes.']);
  const failed = at(product({ idea: { state: 'failed', detail: 'Archie stopped.' } }), 'send-prd');
  assert.deepEqual([failed.state, failed.title], ['next', 'Send the PRD again: Archie stopped.']);
  const drawn = at(product({ idea: { state: 'drawn' }, maps: [map()] }), 'approve-map');
  assert.deepEqual([drawn.state, drawn.ai, drawn.call], ['next', 'when told', { method: 'POST', path: '/api/products/widget-shop/maps/epic-1/approve', body: { revision: 3, toldByPerson: '<what the person told you to approve, in their words>' } }]);
  const go = at(product({ maps: [map({ approved: true }), map({ mapId: 'epic-2' })] }), 'tell-flo-to-go');
  assert.deepEqual([go.state, go.call!.path], ['next', '/api/products/widget-shop/maps/epic-1/go']);
  assert.deepEqual(Object.values(states(product({ maps: [map({ approved: true, go: true })] }))), Array(6).fill('done'));
});

test('a new product that Flo did not finish setting up: start her again with her reason, and nothing is told to go before', () => {
  const made = { ...shop.product, kind: 'new' };
  const maps = [map({ approved: true })];
  const failed = product({ product: made, maps, setup: { state: 'failed', why: 'No board was created.' } });
  const s = at(failed, 'add-agents');
  assert.deepEqual([at(failed, 'connect-github').state, s.state, s.who, s.ai, s.call, at(failed, 'tell-flo-to-go').state], ['done', 'next', 'product team', 'may', { method: 'POST', path: '/portal-api/products/widget-shop/repo', body: { action: 'retry' } }, 'later']);
  assert.match(s.click!, /No board was created\./);
  const busy = product({ product: made, maps, setup: { state: 'working', why: 'Flo is setting it up.' }, github: { ...shop.github, floWorking: true } });
  assert.deepEqual([at(busy, 'add-agents').state, at(busy, 'tell-flo-to-go').state], ['working', 'later']);
  assert.match(at(product({ product: made, setup: { state: 'held', why: 'Flo has no budget left.' } }), 'add-agents').why!, /no budget left/);
  assert.match(at(product({ product: made, setup: { state: 'failed', why: 'No board.' }, mayNotStart: 'Only a fleet admin may.' }), 'add-agents').why!, /No board\. To start her again: Only a fleet admin may\./);
  // Held up: blocked with the reason before anything else, and without a call that would be refused.
  const held = { state: 'held' as const, why: 'Flo has no budget left.' };
  const cody = [{ repo: 'acme/shop', registered: true, agents: agents.map((a) => (a.name === 'Cody' ? { ...a, state: 'missing' as const } : a)) }];
  for (const f of [{ product: { ...made, repos: [] }, github: { ...shop.github, repos: [], floWorking: true, create: { repo: 'acme/shop', visibility: 'private' } }, setup: held },
    { product: made, github: { ...shop.github, repos: cody, floWorking: true }, setup: held }, { github: { ...shop.github, repos: cody, floWorking: true }, held: held.why }] as Array<Partial<ProductFacts>>) {
    const s = at(product(f), f.product?.repos.length === 0 ? 'connect-github' : 'add-agents');
    assert.deepEqual([s.state, s.call], ['blocked', undefined]);
    assert.match(s.why!, /Flo has no budget left\./);
  }
  assert.equal(at(product({ product: made, setup: { state: 'failed', why: 'No board.' }, mayNotStart: 'Only a fleet admin may.' }), 'add-agents').call, undefined);
  // Before there is a repo: her reason is said where the repo is created, and a name that is taken is a question.
  const none = { product: { ...made, repos: [] }, github: { ...shop.github, repos: [], create: { repo: 'acme/shop', visibility: 'private' } }, setup: { state: 'failed' as const, why: 'GitHub refused.' } };
  assert.match(at(product(none as Partial<ProductFacts>), 'connect-github').click!, /^Flo did not create it: GitHub refused\. Press "Let Flo create it"/);
  assert.equal(at(product({ ...none, question: { kind: 'exists', repo: 'acme/shop' } } as Partial<ProductFacts>), 'connect-github').call!.body.action, 'rename');
});

test('Flo is told to go only when the agents are on the repo', () => {
  for (const [state, add] of [['missing', 'next'], ['not-installed', 'blocked'], ['unknown', 'blocked']] as const) {
    const some = agents.map((a) => (a.name === 'Cody' ? { ...a, state } : a));
    const steps = product({ github: { ...shop.github, repos: [{ repo: 'acme/shop', registered: true, agents: some }] }, maps: [map({ approved: true })] });
    assert.deepEqual([at(steps, 'add-agents').state, at(steps, 'tell-flo-to-go').state], [add, 'later'], state);
  }
});

test('a second map that waits for approval is shown while the first is built, or while Archie works on another', () => {
  const second = map({ mapId: 'epic-2', title: 'Returns', revision: 1 });
  for (const idea of [{ state: 'drawn' as const }, { state: 'working' as const }]) {
    const steps = product({ idea, maps: [map({ approved: true, go: true }), second] });
    const approve = at(steps, 'approve-map');
    assert.deepEqual([approve.state, approve.title, approve.call!.path], ['next', 'Approve the intent map: Returns', '/api/products/widget-shop/maps/epic-2/approve']);
    assert.equal(at(steps, 'tell-flo-to-go').state, 'done');
  }
  // The approved one that Flo was not told about comes first.
  const steps = product({ maps: [map({ approved: true, go: true }), map({ mapId: 'epic-3', approved: true }), second] });
  assert.deepEqual([at(steps, 'tell-flo-to-go').state, at(steps, 'tell-flo-to-go').call!.path, at(steps, 'approve-map').state], ['next', '/api/products/widget-shop/maps/epic-3/go', 'later']);
});

test('a PRD sent again that did not become a map is said, whatever older map is there', () => {
  const idea = { state: 'failed' as const, detail: 'Archie stopped.' };
  const waits = product({ idea, maps: [map()] });
  const prd = at(waits, 'send-prd'), approve = at(waits, 'approve-map');
  assert.deepEqual([prd.state, prd.title, prd.call!.path], ['later', 'The newest PRD did not become a map: Archie stopped.', '/portal-api/products/widget-shop/prd']);
  assert.match(prd.click!, /from an earlier PRD/);
  assert.deepEqual([approve.state, approve.title, approve.call!.path], ['next', 'Approve the map of an earlier PRD: Checkout', '/api/products/widget-shop/maps/epic-1/approve']);
  assert.match(approve.click!, /from an earlier PRD/);
  // While Archie works on that map there is nothing to approve, and the PRD is next.
  assert.equal(at(product({ idea, maps: [map({ archie: 'Archie is working.' })] }), 'send-prd').state, 'next');
  assert.match(approve.click!, /^The newest PRD did not become a map\./);
  // A map that names a foreign repo cannot be approved, so it does not come before the PRD.
  const strange = product({ idea, maps: [map({ strangeRepo: 'acme/other' })] });
  assert.deepEqual([at(strange, 'send-prd').state, at(strange, 'approve-map').state, at(strange, 'approve-map').ai], ['next', 'later', 'may']);
  // What was approved and not started still goes first.
  for (const maps of [[map({ approved: true })], [map({ approved: true }), map({ mapId: 'epic-2' })]]) {
    const steps = product({ idea, maps });
    assert.deepEqual([at(steps, 'tell-flo-to-go').state, at(steps, 'send-prd').state], ['next', 'later']);
    assert.match(at(steps, 'send-prd').title, /^The newest PRD did not become a map/);
  }
  const going = product({ idea, maps: [map({ approved: true, go: true })] });
  assert.deepEqual([at(going, 'send-prd').state, at(going, 'approve-map').state], ['next', 'done']);
});

test('the call that registers a product says what may stand in each field, and its step, done by then, names no call', () => {
  const register = at(product(), 'register-product');
  assert.deepEqual([register.state, register.call], ['done', undefined]);
  const { required, properties } = fieldsOf(CALLS['POST /portal-api/products']!.body) as { required: string[]; properties: Record<string, { description?: string; enum?: string[] }> };
  for (const name of ['name', 'kind', 'techLead']) assert.ok(required.includes(name), name);
  for (const name of [...required, 'repos', 'productId']) assert.ok(properties[name]?.description, name);
  assert.deepEqual(properties.kind!.enum, ['new', 'existing']);
});

test('someone who is not on the team, such as a fleet admin, is not told to do what only the team can', () => {
  const steps = product({ outside: ['user:ana.po'] });
  assert.ok(!steps.some((s) => s.state === 'next'));
  assert.deepEqual([at(steps, 'send-prd').state, at(steps, 'send-prd').why], ['blocked', 'Only the product\'s team can do this, and you are not on it. On the team: user:ana.po. One of them does it, or adds you to the team.']);
});

test('a product whose repo is not connected cannot be told to go, whatever is approved', () => {
  const waits = { ...shop.product, repos: [], reposToProve: ['acme/shop'] };
  const github = { ...shop.github, repos: [{ repo: 'acme/shop', registered: false, agents }] };
  const steps = product({ product: waits, github, maps: [map({ approved: true })] });
  assert.deepEqual([at(steps, 'connect-github').state, at(steps, 'tell-flo-to-go').state], ['next', 'later']);
  // Without the one sign-in, Flo asks for a code.
  assert.equal(at(steps, 'connect-github').link, 'https://f.example/fleet/ui/setup/product?repo=widget-shop');
  const busy = product({ product: waits, github: { ...github, working: { unanswered: true, msLeft: 1 } } });
  assert.equal(at(busy, 'connect-github').state, 'working');
  assert.equal(at(product({ product: waits, github: { ...github, floWorking: true } }), 'connect-github').state, 'working');
  const missing = [{ repo: 'acme/shop', registered: true, agents: agents.map((a) => (a.name === 'Cody' ? { ...a, state: 'missing' as const } : a)) }];
  assert.equal(at(product({ github: { ...shop.github, repos: missing, floWorking: true } }), 'add-agents').state, 'working');
  const taken = product({ product: waits, github: { ...github, repos: [], problem: 'acme/shop belongs to another product.' } });
  assert.match(at(taken, 'connect-github').why!, /belongs to another product/);
});

test('the product\'s page shows that something is working, how long to wait, and asks nobody to do anything', () => {
  const steps = product({ idea: { state: 'working' } });
  const page = productPage({ company: 'Acme', principal: 'user:ana', isAdmin: false, product: { productId: 'widget-shop', name: 'Widget Shop', repos: ['acme/shop'], team: [], techLead: 'user:ana', pm: 'user:ana', createdAt: '2027-01-01T00:00:00Z' }, steps });
  const row = /<li data-step="approve-map"[\s\S]*?<\/li>/.exec(page)![0];
  assert.match(row, /data-state="working"/);
  assert.match(row, /Archie is drawing the map\. That takes some minutes\. Look again in a minute\./);
  assert.doesNotMatch(row, /class="who"/);
});

test('Flo\'s open pull request with the board: a person merges it, or her checks run; either way it says when she looks next, and the call is to look now', () => {
  const made = { ...shop.product, kind: 'existing' as const, repos: ['acme/web'], reposToProve: undefined } as ProductFacts['product'];
  const since = '2027-01-01T10:00:00.000Z', at0 = Date.parse(since);
  const github = { ...shop.github, repos: [{ repo: 'acme/web', registered: true, agents: [{ name: 'Flo', state: 'on' as const }] }] } as unknown as ProductFacts['github'];
  const step = (waits: 'checks' | 'person', boardLook: ProductFacts['boardLook'], more: object = {}) => {
    const pull = { url: 'https://github.com/acme/web/pull/3', waits, why: 'Flo opened it.', since, looks: 0, ...more };
    return product({ product: made, github, setup: { state: 'failed', why: pull.why, unsure: true, pull }, boardLook }).find((s) => s.id === 'add-agents')!;
  };
  const soon = { at: at0 + 15 * 60_000, now: at0 };
  const look = { method: 'POST', path: `/portal-api/products/${made.productId}/repo`, body: { action: 'retry' } };
  const person = step('person', soon);
  assert.deepEqual([person.state, person.ai, person.link, person.call], ['next', 'person only', 'https://github.com/acme/web/pull/3', look]);
  assert.match(person.click!, /Flo looks again on 2027-01-01 at 10:15 UTC and goes on by herself when it is merged\. "Look now" makes her look at once\.$/);
  assert.doesNotMatch(person.click!, /[Ss]tart/);
  const checks = step('checks', soon);
  assert.deepEqual([checks.state, checks.waitSeconds, checks.call], ['working', 300, undefined], 'nobody has anything to do');
  assert.match(checks.why!, /10:15 UTC/);
  // Nobody wakes her there, she looked for a week, or she could not be woken.
  for (const [s, said] of [[step('checks', { off: true }), /portal cannot wake Flo by itself/], [step('checks', {}), /looked for a week/], [step('checks', soon, { trouble: 'her budget is spent' }), /not be woken for the last look: her budget is spent\./]] as const) {
    assert.deepEqual([s.state, s.ai, s.call], ['next', 'may', look]);
    assert.match(s.click!, said);
  }
});

test('where the product deploys: nothing of it is the team\'s to do, and it holds up no other step', () => {
  const of = (cloud: ProductFacts['cloud']) => product({ ...(cloud ? { cloud } : {}) });
  const step = (cloud: ProductFacts['cloud']) => at(of(cloud), 'have-a-cloud');
  assert.equal(step(undefined), undefined, 'the fleet does not deploy it');
  assert.deepEqual([step({ state: 'there' }).state, step({ state: 'waits' }).state], ['done', 'done']);
  assert.match(step({ state: 'waits' }).title, /Thanos creates it himself while the first story is built/);
  const none = step({ state: 'missing', why: 'A fleet admin connects a cloud once.' });
  assert.deepEqual([none.state, none.who, none.ai, none.why, none.link], ['blocked', 'fleet admin', 'person only', 'A fleet admin connects a cloud once.', 'https://f.example/fleet/ui/setup']);
  assert.match(none.click!, /once, not for each product/);
  assert.match(step({ state: 'failed', why: 'Permission denied.' }).why!, /could not finish creating it: Permission denied\./);
  assert.match(step({ state: 'removed' }).why!, /does not create it again by himself/);
  const without = states(of(undefined)), { 'have-a-cloud': _it, ...others } = states(of({ state: 'missing', why: 'x.' }));
  assert.deepEqual(others, without);
});

test('the steps name the button as the map\'s page does', () => {
  const steps = readFileSync(new URL('../src/setup/steps.ts', import.meta.url), 'utf8');
  assert.equal(steps.match(/press \\?"Approve and start building\\?"/g)?.length, 3);
  assert.doesNotMatch(steps, /(Read|it,) (then|and) press Approve\b/);
});
