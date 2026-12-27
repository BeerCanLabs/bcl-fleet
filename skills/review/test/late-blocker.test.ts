// A blocker found late, from the round that finds it to the merge, with the real round, its real report and the real
// merge gate (process/severity-rubric.md, "A blocker found late"). Nothing in this file waits for a person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runMergeGate, type GitHubGet } from '../../../portal/src/review/merge-gate.ts';
import { runRound } from '../src/round.ts';
import { DEFAULT_REVIEW_CONFIG, plantedDiff, sandboxRuntime } from '../src/sandbox.ts';
import type { RoundInput, RoundResult } from '../src/types.ts';

const FOUND = '1'.repeat(40), FIXED = '2'.repeat(40);
const REPO = '/repos/example/widget';

/** One pull request on GitHub, by example-cody[bot]. */
function pullRequest() {
  const gh = { head: FOUND, comments: [] as object[], reviews: [] as object[], clock: 0, access: { sam: 'write', visitor: 'read' } as Record<string, string> };
  const at = () => new Date(Date.UTC(2026, 0, 1, 0, gh.clock++)).toISOString();
  const get: GitHubGet = async (path) => {
    const p = path.split('?')[0]!.slice(REPO.length);
    const ok = (body: unknown) => ({ status: 200, body });
    if (p === '/pulls/7') return ok({ state: 'open', draft: false, user: { login: 'example-cody[bot]' }, head: { sha: gh.head }, base: { ref: 'main', repo: { default_branch: 'main' } }, changed_files: 1 });
    if (p === '/contents/sdlc.yaml') return ok({ content: Buffer.from('review:\n  reviewer_login: example-rev[bot]\n').toString('base64') });
    if (p === '/pulls/7/reviews') return ok(gh.reviews);
    if (p === '/issues/7/comments') return ok(gh.comments);
    if (p === '/branches/main') return ok({});
    if (p === '/rules/branches/main') return ok([]);
    if (p.endsWith('/check-runs')) return ok({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 1 } }] });
    if (p.endsWith('/status')) return ok({ statuses: [] });
    const who = /^\/collaborators\/(.+)\/permission$/.exec(p)?.[1];
    return who ? ok({ permission: gh.access[decodeURIComponent(who)] ?? 'write' }) : { status: 404, body: {} };
  };
  return {
    gh,
    gate: () => runMergeGate(get, { repo: 'example/widget', pr: 7 }),
    say: (login: string, body: string, type = 'User') => { const t = at(); gh.comments.push({ user: { login, type }, body, created_at: t, updated_at: t }); },
    /** Rev posts the round's report, as an approval when the round is clean. */
    post(r: RoundResult) {
      if (r.outcome === 'approve') gh.reviews.push({ user: { login: 'example-rev[bot]' }, state: 'APPROVED', commit_id: gh.head, submitted_at: at(), body: r.report });
      else this.say('example-rev[bot]', r.report, 'Bot');
    },
  };
}

const round = (over: Partial<RoundInput>, finds: boolean) => {
  const runtime = sandboxRuntime();
  runtime.review = async (task) => ({ findings: finds && task.juror === 'juror-2' ? [{ id: 'f', severity: 'blocker', file: 'src/add.ts', line: 90, finding: 'drops the permission check' }] : [] });
  return runRound({
    repo: 'example/widget', pr: 7, head_sha: FOUND, round: 2, prior_send_backs: 1, config: DEFAULT_REVIEW_CONFIG, config_version: 1, story: { goal: '', acceptance: [] }, pr_body: '',
    diff: plantedDiff(), changed_files: ['src/add.ts'], changed_lines: [{ file: 'src/add.ts', line: 2 }], previous_kept: [], ci_green: true, ...over,
  } as RoundInput, runtime);
};

test('found late, fixed by Cody, approved by Rev, merged: only agents take part', async () => {
  const pr = pullRequest();
  const found = await round({}, true);
  assert.equal(found.outcome, 'send_back');
  pr.post(found);
  assert.deepEqual(await pr.gate(), { merge: false, reason: 'no_approval', head_sha: FOUND });
  // An approval of the same head would not get it merged.
  const unfixed = pullRequest();
  unfixed.post(found);
  unfixed.post(await round({}, false));
  assert.equal((await unfixed.gate()).reason, 'late_blocker_to_fix');
  pr.gh.head = FIXED;
  pr.post(await round({ head_sha: FIXED, round: 3, prior_send_backs: found.send_backs, previous_kept: found.kept, prior_late_blockers: found.late_blockers }, false));
  assert.deepEqual(await pr.gate(), { merge: true, reason: 'jury_approval', head_sha: FIXED, approved_by: 'example-rev[bot]' });
  assert.ok(pr.gh.comments.every((c) => (c as { user: { type: string } }).user.type === 'Bot'), 'no person said anything');
});

test('a person who may accept it does: the gate hands it back to Rev, who counts again, and it merges', async () => {
  const pr = pullRequest();
  const found = await round({}, true);
  pr.post(found);
  for (const [login, type] of [['example-cody[bot]', 'User'], ['example-rev[bot]', 'User'], ['example-flow[bot]', 'Bot'], ['visitor', 'User']] as const) {
    pr.say(login, 'late blocker: accept', type);
    assert.equal((await pr.gate()).reason, 'no_approval', `${login} may not accept it`);
  }
  pr.say('sam', 'late blocker: fix');
  assert.equal((await pr.gate()).reason, 'no_approval', 'the old form does nothing');
  pr.say('sam', 'late blocker: accept\n\nIt is behind a flag.');
  const answer = await pr.gate();
  assert.deepEqual([answer.reason, answer.accepted_late_blockers], ['late_blocker_accepted', found.late_blockers.map((f) => f.id)]);
  pr.post(await round({ accepted_late_blockers: answer.accepted_late_blockers! }, true));
  assert.equal((await pr.gate()).merge, true);
});
