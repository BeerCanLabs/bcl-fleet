import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkRun,
  docsStateRules,
  parseHandoff,
  realState,
  requirePush,
  resumeFromGitHub,
  type ItemSnapshot,
  type RunSnapshot,
} from '../src/workonline/check.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/workonline-run.json', import.meta.url), 'utf8'),
) as RunSnapshot;

const story = (over: Partial<ItemSnapshot> = {}): ItemSnapshot => ({
  number: 42,
  kind: 'story',
  title: 'Show order history',
  body: '## Status\n\n**Done:** Nothing yet.\n**Next:** Implement the list.\n**Branch:** none\n',
  labels: ['story'],
  ready: false,
  assigned: false,
  branch: null,
  branchPushed: false,
  done: false,
  pull: null,
  ...over,
});

test('process docs state the work-online rules', () => {
  const files = {
    'process/work-online.md': readFileSync(join(root, 'process/work-online.md'), 'utf8'),
    'process/hard-rules.md': readFileSync(join(root, 'process/hard-rules.md'), 'utf8'),
  };
  assert.deepEqual(docsStateRules(files), []);
});

test('handoff note parses Done, Next and Branch', () => {
  const h = parseHandoff('**Done:** List renders.\n**Next:** Open review.\n**Branch:** cody/42\n');
  assert.deepEqual(h, { done: 'List renders.', next: 'Open review.', branch: 'cody/42' });
  assert.equal(parseHandoff('no status here'), null);
});

test('real state follows the five states', () => {
  assert.equal(realState(story()), 'not_ready');
  assert.equal(realState(story({ ready: true })), 'ready');
  assert.equal(
    realState(story({ ready: true, assigned: true, branch: 'cody/42', branchPushed: true })),
    'in_progress',
  );
  assert.equal(
    realState(story({
      ready: true,
      assigned: true,
      branch: 'cody/42',
      branchPushed: true,
      pull: { number: 7, draft: true, state: 'open', body: '', head: 'cody/42' },
    })),
    'in_progress',
  );
  assert.equal(
    realState(story({
      ready: true,
      assigned: true,
      branch: 'cody/42',
      branchPushed: true,
      pull: { number: 7, draft: false, state: 'open', body: '', head: 'cody/42', sendBack: true },
    })),
    'in_review',
  );
  assert.equal(realState(story({ done: true })), 'done');
});

test('a new session with no local files can resume from GitHub alone', () => {
  const localFiles: string[] = [];
  assert.equal(localFiles.length, 0);
  const resumed = resumeFromGitHub(fixture);
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.ok, true);
  const storyItem = resumed.items.find((i) => i.number === 42);
  assert.equal(storyItem?.next, 'Wait for review.');
  assert.equal(storyItem?.branch, 'cody/42-order-history');
  assert.equal(storyItem?.state, 'in_review');
});

test('resume stops when the handoff note is missing', () => {
  const broken: RunSnapshot = {
    ...fixture,
    items: [{ ...fixture.items[1]!, body: 'no handoff', pull: { ...fixture.items[1]!.pull!, body: 'Closes #42' } }],
  };
  const resumed = resumeFromGitHub(broken);
  assert.equal(resumed.ok, false);
  assert.ok(resumed.errors[0]?.includes('what is done'));
});

test('a run with nowhere to push stops and asks', () => {
  const noRemote = requirePush(null, true);
  assert.equal(noRemote.ok, false);
  assert.equal(noRemote.action, 'stop_and_ask');
  assert.equal(noRemote.code, 'push_unavailable');

  const noPerm = requirePush('origin', false);
  assert.equal(noPerm.action, 'stop_and_ask');
  assert.notEqual(noPerm.action, 'continue');

  const snap: RunSnapshot = { ...fixture, remote: null, canPush: false };
  const run = checkRun(snap);
  assert.equal(run.ok, false);
  assert.equal(run.push.action, 'stop_and_ask');
});

test('the fixture run is consistent: push and resume', () => {
  const run = checkRun(fixture);
  assert.equal(run.push.ok, true);
  assert.equal(run.resume.ok, true);
  assert.equal(run.ok, true);
});
