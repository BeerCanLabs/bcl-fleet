// The list of what is left (docs/whats-left.md): each stage of fleet setup and of a product, and what is said when
// something cannot be seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fleetSteps, productSteps, settingsBody, type FleetFacts, type ProductFacts, type Step } from '../src/setup/steps.ts';
import { CALLS } from '../src/calls.ts';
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
const all: FleetFacts = {
  base: 'https://f.example/fleet', agents: 'there', toApprove: { list: list() }, org: 'acme', apps: rows('installed'), canCreateApps: true, readiness: READY,
  settings: { company_name: 'Acme', cloud: { target: 'aws' } }, missing: [], testProduct: { environment: true }, prefill: null, approval: approval(),
};
const agentsItem = (more: object) => [{ id: 'agents', label: '', state: 'not-ready' as const, detail: 'Flo: no model.', ...more }, READY[1]!];
const states = (steps: Step[]) => Object.fromEntries(steps.map((s) => [s.id, s.state]));
const at = (steps: Step[], id: string) => steps.find((s) => s.id === id)!;
function check(steps: Step[]): Step[] {
  assert.ok(steps.filter((s) => s.state === 'next').length <= 1, 'one step is next');
  for (const s of steps) {
    assert.ok(s.call || (s.link && s.click), `${s.id} has a call, or a link with what to click`);
    assert.equal(Boolean(s.why), s.state === 'blocked', `${s.id} says why when it is blocked, and only then`);
    assert.ok(!('after' in s));
    // An approval by an AI always carries the word that the person told it to.
    if (s.call && s.ai === 'when told') assert.ok('toldByPerson' in s.call.body, s.id);
    if (s.ai === 'person only') assert.ok(s.link, s.id);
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
  const record = cloud({ testProduct: { environment: false }, readiness: thanos('not-configured'), prefill: { cloud: 'gcp', region: 'europe-west1', environment: 'test' } });
  assert.deepEqual([record.call!.method, record.call!.path, record.call!.body.cloud, record.call!.body.region], ['PUT', '/portal-api/thanos-environments/fleet-test-product', 'gcp', 'europe-west1']);
  assert.deepEqual([cloud({ readiness: thanos('not-reachable') }).state, cloud({ readiness: thanos('not-checked') }).state], ['blocked', 'blocked']);
});

test('approval: not given, paused, a product without a team, an old factory', () => {
  const of = (v: Partial<SetupApprovalView>) => at(fleet({ approval: approval(v) }), 'approve-setup');
  assert.deepEqual([of({ state: 'none' }).state, of({ state: 'none' }).call], ['next', { method: 'PUT', path: '/portal-api/setup-approval', body: { perDay: 20, toldByPerson: '<what the person told you to approve, in their words>' } }]);
  assert.deepEqual([of({ pausedSince: '2026-12-30T10:00:00Z' }).state, of({ pausedSince: '2026-12-30T10:00:00Z' }).call!.path], ['next', '/portal-api/setup-approval/resume']);
  assert.equal(of({ missing: ['Shop'] }).state, 'next');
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
  assert.deepEqual([at(drawing, 'send-prd').state, at(drawing, 'approve-map').state, at(drawing, 'approve-map').why], ['done', 'blocked', 'Archie is drawing the map. Ask again in a few minutes.']);
  const failed = at(product({ idea: { state: 'failed', detail: 'Archie stopped.' } }), 'send-prd');
  assert.deepEqual([failed.state, failed.title], ['next', 'Send the PRD again: Archie stopped.']);
  const drawn = at(product({ idea: { state: 'drawn' }, maps: [map()] }), 'approve-map');
  assert.deepEqual([drawn.state, drawn.ai, drawn.call], ['next', 'when told', { method: 'POST', path: '/api/products/widget-shop/maps/epic-1/approve', body: { revision: 3, toldByPerson: '<what the person told you to approve, in their words>' } }]);
  const go = at(product({ maps: [map({ approved: true }), map({ mapId: 'epic-2' })] }), 'tell-flo-to-go');
  assert.deepEqual([go.state, go.call!.path], ['next', '/api/products/widget-shop/maps/epic-1/go']);
  assert.deepEqual(Object.values(states(product({ maps: [map({ approved: true, go: true })] }))), Array(6).fill('done'));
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

test('the call that registers a product has every required field and says what may stand there', () => {
  const { path, body } = at(product(), 'register-product').call!;
  for (const name of [...fieldsOf(CALLS[`POST ${path}`]!.body).required, 'repos', 'productId']) assert.ok(name in body, name);
  assert.match(String(body.kind), /new.*existing/);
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
  assert.equal(at(busy, 'connect-github').state, 'blocked');
  const taken = product({ product: waits, github: { ...github, repos: [], problem: 'acme/shop belongs to another product.' } });
  assert.match(at(taken, 'connect-github').why!, /belongs to another product/);
});
