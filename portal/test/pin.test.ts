import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideMerge,
  flowHandlePullRequest,
  formatPinCheckMarker,
  parsePinCheckMarker,
  parsePinSha,
  routePullRequest,
  runPinCheck,
  type PinCheckLookups,
  type PinSettings,
  type PullRequestRef,
} from '../src/review/pin.ts';

const PINNED = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OTHER = 'cccccccccccccccccccccccccccccccccccccccc';

const settings: PinSettings = {
  deployRepo: 'example/widget-deploy',
  pinPath: 'deploy/pin',
  sourceRepo: 'example/widget',
  defaultBranch: 'main',
};

function lookups(over: Partial<PinCheckLookups> & { pin?: string | null } = {}): PinCheckLookups {
  const pin = over.pin === undefined ? `${PINNED}\n` : over.pin;
  return {
    readPinFile: over.readPinFile ?? (() => pin),
    commitOnDefaultBranch: over.commitOnDefaultBranch ?? ((_repo, _branch, sha) => sha === PINNED),
    requiredChecksGreen: over.requiredChecksGreen ?? ((_repo, sha) => sha === PINNED),
  };
}

function pinOnlyPr(over: Partial<PullRequestRef> = {}): PullRequestRef {
  return {
    repo: settings.deployRepo!,
    pr: 12,
    headSha: HEAD,
    files: [{ path: 'deploy/pin' }],
    ...over,
  };
}

test('a pin-only pull request is approved by the pin check and a mixed pull request goes to the full round', () => {
  const pinOnly = flowHandlePullRequest({
    pr: pinOnlyPr(),
    settings,
    lookups: lookups(),
    authorIdentity: 'cody',
    reviewerIdentity: 'rev',
    headChecksGreen: true,
  });
  assert.equal(pinOnly.route, 'pin-check');
  assert.equal(pinOnly.pinCheck?.outcome, 'approve');
  assert.equal(pinOnly.pinCheck?.jurors, 0);
  assert.equal(pinOnly.startFullRound, false);
  assert.equal(pinOnly.jurorsStarted, 0);
  assert.deepEqual(pinOnly.merge, { merge: true, reason: 'pin_check_approval' });
  if (pinOnly.pinCheck?.outcome === 'approve') {
    assert.equal(pinOnly.pinCheck.record.pinned_sha, PINNED);
    assert.equal(pinOnly.pinCheck.record.head_sha, HEAD);
  }

  const mixed = flowHandlePullRequest({
    pr: pinOnlyPr({ files: [{ path: 'deploy/pin' }, { path: 'README.md' }] }),
    settings,
    lookups: lookups(),
    authorIdentity: 'cody',
    reviewerIdentity: 'rev',
    headChecksGreen: true,
  });
  assert.equal(mixed.pinCheck?.outcome, 'full-review');
  if (mixed.pinCheck?.outcome === 'full-review') assert.equal(mixed.pinCheck.reason, 'not_pin_only');
  assert.equal(mixed.startFullRound, true);
  assert.equal(mixed.merge.merge, false);
  assert.equal(mixed.merge.reason, 'full_round_required');
});

test('Flow routes deploy-repo pull requests to the pin check and every other repo to the full round', () => {
  assert.equal(routePullRequest('example/widget-deploy', settings), 'pin-check');
  assert.equal(routePullRequest('example/widget', settings), 'full-round');
  assert.equal(routePullRequest('example/widget-deploy', { ...settings, deployRepo: null }), 'full-round');
});

test('the pin SHA is read from the pin file, including a sha assignment', () => {
  assert.equal(parsePinSha(`${PINNED}\n`), PINNED);
  assert.equal(parsePinSha(`# deploy pin\nsha: ${PINNED}\n`), PINNED);
  assert.equal(parsePinSha(`commit=${PINNED}`), PINNED);
  assert.equal(parsePinSha('not-a-sha'), null);
  assert.equal(parsePinSha(`${PINNED}\n${OTHER}\n`), null);
});

test('pin check answers full-review when the pin is unreadable, off the default branch, or red', () => {
  const unreadable = runPinCheck(pinOnlyPr(), settings, lookups({ pin: 'latest\n' }));
  assert.deepEqual(unreadable, { outcome: 'full-review', jurors: 0, reason: 'unreadable_pin' });

  const missing = runPinCheck(pinOnlyPr(), settings, lookups({ pin: null }));
  assert.equal(missing.outcome, 'full-review');
  if (missing.outcome === 'full-review') assert.equal(missing.reason, 'unreadable_pin');

  const offBranch = runPinCheck(pinOnlyPr(), settings, lookups({ commitOnDefaultBranch: () => false }));
  assert.equal(offBranch.outcome, 'full-review');
  if (offBranch.outcome === 'full-review') assert.equal(offBranch.reason, 'commit_not_on_default_branch');

  const red = runPinCheck(pinOnlyPr(), settings, lookups({ requiredChecksGreen: () => false }));
  assert.equal(red.outcome, 'full-review');
  if (red.outcome === 'full-review') assert.equal(red.reason, 'pinned_checks_not_green');
});

test('a rename of the pin file or an empty diff is not pin-only', () => {
  const renamed = runPinCheck(
    pinOnlyPr({ files: [{ path: 'deploy/pin', previousPath: 'old/pin' }] }),
    settings,
    lookups(),
  );
  assert.equal(renamed.outcome, 'full-review');
  if (renamed.outcome === 'full-review') assert.equal(renamed.reason, 'not_pin_only');

  const empty = runPinCheck(pinOnlyPr({ files: [] }), settings, lookups());
  assert.equal(empty.outcome, 'full-review');
});

test('Flow does not merge a pin-check approval outside the deploy repo, on a moved head, or on red CI', () => {
  const approval = {
    identity: 'rev',
    kind: 'pin-check' as const,
    headSha: HEAD,
    outcome: 'approve',
    markerRepo: settings.deployRepo!,
  };

  assert.deepEqual(
    decideMerge({
      repo: 'example/widget',
      headSha: HEAD,
      authorIdentity: 'cody',
      approval,
      requiredChecksGreen: true,
      settings,
    }),
    { merge: false, reason: 'pin_approval_outside_deploy_repo' },
  );

  assert.equal(
    decideMerge({
      repo: settings.deployRepo!,
      headSha: OTHER,
      authorIdentity: 'cody',
      approval,
      requiredChecksGreen: true,
      settings,
    }).reason,
    'head_moved',
  );

  assert.equal(
    decideMerge({
      repo: settings.deployRepo!,
      headSha: HEAD,
      authorIdentity: 'cody',
      approval,
      requiredChecksGreen: false,
      settings,
    }).reason,
    'checks_not_green',
  );

  const held = flowHandlePullRequest({
    pr: pinOnlyPr(),
    settings,
    lookups: lookups(),
    authorIdentity: 'cody',
    reviewerIdentity: 'rev',
    headChecksGreen: false,
  });
  assert.equal(held.pinCheck?.outcome, 'approve');
  assert.equal(held.merge.merge, false);
  assert.equal(held.merge.reason, 'checks_not_green');
});

test('the pin-check marker round-trips and holds no pull request text', () => {
  const result = runPinCheck(pinOnlyPr(), settings, lookups());
  assert.equal(result.outcome, 'approve');
  if (result.outcome !== 'approve') return;
  const marker = formatPinCheckMarker(result.record);
  assert.match(marker, /fleet-pin-check/);
  assert.doesNotMatch(marker, /Closes #/);
  assert.deepEqual(parsePinCheckMarker(`report\n${marker}\n`), result.record);
  assert.equal(parsePinCheckMarker('no marker'), null);
});

test('a mixed pin pull request can merge only after a jury approval on the same head', () => {
  const mixed = decideMerge({
    repo: settings.deployRepo!,
    headSha: HEAD,
    authorIdentity: 'cody',
    approval: { identity: 'rev', kind: 'jury', headSha: HEAD, outcome: 'approve' },
    requiredChecksGreen: true,
    settings,
  });
  assert.deepEqual(mixed, { merge: true, reason: 'jury_approval' });
});
