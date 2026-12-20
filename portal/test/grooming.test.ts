import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CommentLog, formatApprovalComment, isExplicitInstruction, recordDecision } from '../src/grooming/approval.ts';
import { itemVersion, parseGroomingItem, versionStamp } from '../src/grooming/item.ts';
import { resolveRole } from '../src/grooming/roles.ts';
import { GroomingSession } from '../src/grooming/session.ts';
import { viewForRole } from '../src/grooming/view.ts';

const storyMd = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const mapYaml = readFileSync(new URL('../../process/templates/examples/epic-map-40.yaml', import.meta.url), 'utf8');
const skillYaml = readFileSync(new URL('../../skills/sdlc-trio/skill.yaml', import.meta.url), 'utf8');
const skillMd = readFileSync(new URL('../../skills/sdlc-trio/SKILL.md', import.meta.url), 'utf8');

const story = parseGroomingItem(storyMd);
const epic = parseGroomingItem(epicMd);
const map = parseGroomingItem(mapYaml);

const team = {
  product: ['pat.po'],
  design: ['dee.design'],
  engineering: ['tl.lee'],
};

test('role aliases resolve to product, design, and engineering', () => {
  assert.equal(resolveRole('pm'), 'product');
  assert.equal(resolveRole('product_owner'), 'product');
  assert.equal(resolveRole('designer'), 'design');
  assert.equal(resolveRole('tech_lead'), 'engineering');
  assert.equal(resolveRole('reviewer'), null);
});

test('product view shows outcome, scope, and criteria, and summarizes engineering', () => {
  const view = viewForRole(epic, 'product');
  assert.equal(view.role, 'product');
  assert.match(view.text, /Customers can see and repeat their past orders/);
  assert.match(view.text, /In scope/);
  assert.match(view.text, /Out of scope/);
  assert.match(view.text, /Engineering summary/);
  assert.doesNotMatch(view.text, /## Architecture/);
  assert.doesNotMatch(view.text, /## Security and authorization/);
});

test('design view shows user-facing parts of a story', () => {
  const view = viewForRole(story, 'design');
  assert.match(view.text, /New list section under the profile card/);
  assert.match(view.text, /the 20 newest orders are listed/);
  assert.doesNotMatch(view.text, /## Architecture/);
  assert.doesNotMatch(view.text, /GET \/orders/);
});

test('engineering view shows architecture, dependencies, tests, and security', () => {
  const view = viewForRole(story, 'engineering');
  assert.match(view.text, /## Architecture/);
  assert.match(view.text, /GET \/orders\?limit=20/);
  assert.match(view.text, /## Dependencies/);
  assert.match(view.text, /#41/);
  assert.match(view.text, /## Test plan/);
  assert.match(view.text, /e2e/);
  assert.match(view.text, /## Security and authorization/);
  assert.match(view.text, /personal data/);
  assert.doesNotMatch(view.text, /## Engineering summary/);
});

test('each role sees a different view of the same epic map', () => {
  const product = viewForRole(map, 'product');
  const design = viewForRole(map, 'design');
  const engineering = viewForRole(map, 'engineering');
  assert.match(product.text, /Working at end of each phase/);
  assert.match(design.text, /Demo 2/);
  assert.match(design.text, /account page lists the customer's 20 newest orders/);
  assert.match(engineering.text, /depends on A/);
  assert.notEqual(product.text, design.text);
  assert.notEqual(design.text, engineering.text);
});

test('design view offers na when there is no user-facing change', () => {
  const noUi = parseGroomingItem(storyMd.replace(
    /design: .*/,
    'design: No user-facing change.',
  ).replace(/then: the 20 newest orders are listed[^\n]*/, 'then: the API returns 20 orders')
    .replace(/then: the page shows "No orders yet"[^\n]*/, 'then: the API returns an empty list')
    .replace(/then: they are redirected to sign-in[^\n]*/, 'then: the API returns 401'));
  const view = viewForRole(noUi, 'design');
  assert.match(view.text, /no user-facing change/i);
  assert.match(view.text, /record na/);
});

test('opening a session as different roles shows each role view', () => {
  const product = new GroomingSession({ actor: 'pat.po', team });
  const design = new GroomingSession({ actor: 'dee.design', team });
  const engineering = new GroomingSession({ actor: 'tl.lee', team });
  assert.match(product.view(epicMd).text, /product view of epic #40/);
  assert.match(design.view(epicMd).text, /design view of epic #40/);
  assert.match(engineering.view(epicMd).text, /engineering view of epic #40/);
});

test('no explicit instruction posts no approval comment', () => {
  const log = new CommentLog();
  const session = new GroomingSession({ actor: 'pat.po', role: 'product', team }, log);
  session.view(epicMd);
  const ended = session.end();
  assert.equal(ended.posted, false);
  assert.equal(ended.error, 'instruction_required');
  const refused = session.record('approve', null);
  assert.equal(refused.posted, false);
  assert.equal(refused.error, 'instruction_required');
  const vague = session.record('approve', 'looks good');
  assert.equal(vague.posted, false);
  assert.equal(log.comments.length, 0);
});

test('an explicit instruction posts the approval in the fixed format with the version stamp', () => {
  const log = new CommentLog();
  const session = new GroomingSession({ actor: 'pat.po', role: 'product', team }, log);
  const view = session.view(epicMd);
  const result = session.record('approve', 'Please record my approval');
  assert.equal(result.posted, true);
  assert.equal(log.comments.length, 1);
  const body = log.comments[0]!.body;
  assert.equal(body, formatApprovalComment({
    item: '#40',
    level: 'epic',
    role: 'product',
    decision: 'approve',
    version: view.version,
  }));
  assert.match(body, /^FLEET-APPROVAL v1\nitem: #40\nlevel: epic\nrole: product\ndecision: approve\nversion: [0-9a-f]{12}$/);
  assert.equal(view.version, itemVersion(epic));
});

test('version stamp is the first 12 hex characters of SHA-256 of title and body', () => {
  const stamp = versionStamp('Title', 'Body line  \nNext');
  assert.equal(stamp, versionStamp('Title', 'Body line\nNext'));
  assert.match(stamp, /^[0-9a-f]{12}$/);
  assert.notEqual(stamp, versionStamp('Title', 'Changed'));
});

test('a stale shown version posts nothing', () => {
  const log = new CommentLog();
  const result = recordDecision({
    item: epic,
    role: 'product',
    decision: 'approve',
    actor: 'pat.po',
    explicit_instruction: 'record my approval',
    shown_version: '000000000000',
    team,
  }, log);
  assert.equal(result.posted, false);
  assert.equal(result.error, 'item_changed');
  assert.equal(log.comments.length, 0);
});

test('a person cannot record a decision for a role they do not hold', () => {
  const log = new CommentLog();
  const result = recordDecision({
    item: epic,
    role: 'engineering',
    decision: 'approve',
    actor: 'pat.po',
    explicit_instruction: 'record my approval',
    team,
  }, log);
  assert.equal(result.posted, false);
  assert.equal(result.error, 'role_not_held');
  assert.equal(log.comments.length, 0);
});

test('a secret-shaped note is refused and nothing is posted', () => {
  const log = new CommentLog();
  const result = recordDecision({
    item: epic,
    role: 'product',
    decision: 'approve',
    actor: 'pat.po',
    explicit_instruction: 'record my approval',
    note: 'token ghp_abcdefghijklmnopqrstuvwxyz1234',
    team,
  }, log);
  assert.equal(result.posted, false);
  assert.equal(result.error, 'secret_rejected');
  assert.equal(log.comments.length, 0);
  assert.doesNotMatch(result.message, /ghp_/);
});

test('looks good is not an explicit instruction; naming the decision is', () => {
  assert.equal(isExplicitInstruction('looks good', 'approve'), false);
  assert.equal(isExplicitInstruction('', 'approve'), false);
  assert.equal(isExplicitInstruction(null, 'approve'), false);
  assert.equal(isExplicitInstruction('Please record my approval', 'approve'), true);
  assert.equal(isExplicitInstruction('record na for design', 'na'), true);
});

test('the sdlc-trio skill pack names the role views and the no-unprompted-approval rule', () => {
  assert.match(skillYaml, /^id: sdlc-trio$/m);
  assert.match(skillYaml, /required: \[item, role, decision, actor, explicit_instruction\]/);
  assert.match(skillYaml, /never post an approval/);
  assert.match(skillYaml, /product.approval_rule/);
  assert.match(skillMd, /explicit instruction/);
  assert.match(skillMd, /\*\*product:\*\*/);
  assert.match(skillMd, /\*\*design:\*\*/);
  assert.match(skillMd, /\*\*engineering:\*\*/);
});

test('CLI view prints the engineering view; CLI record without instruction posts nothing', () => {
  const cli = fileURLToPath(new URL('../src/grooming/cli.ts', import.meta.url));
  const storyPath = fileURLToPath(new URL('../../process/templates/examples/story.example.md', import.meta.url));
  const view = spawnSync(process.execPath, [cli, 'view', storyPath, '--role', 'engineering'], { encoding: 'utf8' });
  assert.equal(view.status, 0, view.stderr);
  assert.match(view.stdout, /engineering view of story #42/);
  assert.match(view.stdout, /## Architecture/);

  const refused = spawnSync(process.execPath, [cli, 'record', storyPath, '--role', 'product', '--actor', 'pat.po', '--decision', 'approve'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /instruction_required/);
  assert.equal(refused.stdout.trim(), '');

  const posted = spawnSync(process.execPath, [
    cli, 'record', storyPath, '--role', 'product', '--actor', 'pat.po', '--decision', 'approve',
    '--instruction', 'Please record my approval',
  ], { encoding: 'utf8' });
  assert.equal(posted.status, 0, posted.stderr);
  assert.match(posted.stdout, /FLEET-APPROVAL v1/);
  assert.match(posted.stdout, /role: product/);
  assert.match(posted.stdout, /version: [0-9a-f]{12}/);
});
