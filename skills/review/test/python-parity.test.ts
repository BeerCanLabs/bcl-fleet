// The factory runs skills in Python with the standard library only, so the gate logic has a Python twin in each
// packaged skill. These tests hold the two alike, and run the packages from a clean folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { GitHubFetch } from '../../../access/http.ts';
import type { TokenBroker } from '../../../access/interface.ts';
import { packSkillDir, skillDir } from '../../../installer/src/skill-package.ts';
import { gateQaResult } from '../../../portal/src/qa/gate.ts';
import { brokerReader, GateReadError, runMergeGate, runPinCheckOnGitHub, type GitHubGet } from '../../../portal/src/review/merge-gate.ts';
import { mergeReviews } from '../../tally/src/merge.ts';
import { parseEpicMarker, runEpicRound } from '../src/epic-round.ts';
import { fixedEpic, plantedEpic } from '../src/epic-sandbox.ts';
import { parseMarker } from '../src/gate.ts';
import { lateId } from '../src/late.ts';
import { runRound } from '../src/round.ts';
import { DEFAULT_REVIEW_CONFIG, SANDBOX_SHA_1 } from '../src/sandbox.ts';
import { changedSections, hashTicketText, ticketSections } from '../src/ticket.ts';
import { RUBRIC } from '../src/task.ts';
import type { Finding, Severity } from '../src/types.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
type Answers = Record<string, unknown>;
interface Case { name: string; repo: string; pr: number; reviewer?: string; github: Answers; expect: Record<string, unknown> }
const fixture = <T>(path: string) => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T;
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;

function fakeGet(answers: Answers): GitHubGet {
  const turns = new Map<string, number>();
  return async (path) => {
    let body = path in answers ? answers[path] : { $status: 404 };
    const then = (body as { $then?: unknown[] } | null)?.$then;
    if (then) {
      const turn = turns.get(path) ?? 0;
      turns.set(path, turn + 1);
      body = then[Math.min(turn, then.length - 1)];
    }
    return { status: (body as { $status?: number } | null)?.$status ?? 200, body };
  };
}

async function matches(expected: Record<string, unknown>, run: () => Promise<object>): Promise<void> {
  if ('error' in expected) {
    await assert.rejects(run, (err) => err instanceof GateReadError && err.code === expected.error);
    return;
  }
  const got = plain(await run()) as Record<string, unknown>;
  assert.deepEqual({ ...got, ...expected }, got);
}

for (const { file, run } of [
  { file: 'skills/board-ops/tests/fixtures/merge_gate.json', run: (get: GitHubGet, c: Case) => runMergeGate(get, { repo: c.repo, pr: c.pr, reviewerLogin: c.reviewer }) },
  { file: 'skills/review/tests/fixtures/pin_check.json', run: (get: GitHubGet, c: Case) => runPinCheckOnGitHub(get, c.repo, c.pr) },
]) {
  test(`${file}: TypeScript gives the answers the Python tests expect`, async (t) => {
    const shared = fixture<{ github: Answers; cases: Case[] }>(file);
    for (const c of shared.cases) await t.test(c.name, () => matches(c.expect, () => run(fakeGet({ ...shared.github, ...c.github }), c)));
  });
}

test('skills/qa/tests/fixtures/qa_gate.json: TypeScript gives the answers the Python tests expect', () => {
  for (const c of fixture<{ cases: Array<{ name: string; result: unknown; head: string; expect: unknown }> }>('skills/qa/tests/fixtures/qa_gate.json').cases) {
    assert.deepEqual(plain(gateQaResult({ result: c.result, current_head_sha: c.head })), c.expect, c.name);
  }
});

test('the merge gate reads GitHub with a token access/ scoped to the one repo, read only', async () => {
  const shared = fixture<{ github: Answers }>('skills/board-ops/tests/fixtures/merge_gate.json');
  const asked: unknown[] = [];
  const broker = {
    tokenFor: async (identity: string, repos: string[], permissions: object) => {
      asked.push({ identity, repos, permissions });
      return { token: 'short-lived', expiresAt: '', repos, permissions };
    },
  } as unknown as TokenBroker;
  const get = fakeGet(shared.github);
  const fetchFn: GitHubFetch = async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.authorization, 'Bearer short-lived');
    const { status, body } = await get(url.replace('http://github.test', ''));
    return { ok: status === 200, status, json: async () => body };
  };
  const decision = await runMergeGate(brokerReader(broker, 'flow', fetchFn, 'http://github.test'), { repo: 'example/widget', pr: 7 });
  assert.equal(decision.merge, true);
  assert.deepEqual(asked, [{ identity: 'flow', repos: ['example/widget'], permissions: { contents: 'read', pull_requests: 'read', issues: 'read', checks: 'read', statuses: 'read' } }]);
});

test('every shared module is the same in each package (node scripts/pack-skill.mjs --sync-shared)', async () => {
  const packer = await import(pathToFileURL(join(ROOT, 'scripts/pack-skill.mjs')).href) as { staleShared(): string[] };
  assert.deepEqual(packer.staleShared(), []);
});

/** A small seeded generator, so a failure repeats. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32;
  };
  return { pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!, chance: (p: number) => next() < p };
}

/** Calls tools of one skill folder in a fresh Python, the way the factory loads them: folder last on the path while it loads. */
const DRIVER = `
import importlib.util, json, sys
folder, entry, calls = sys.argv[1], sys.argv[2], json.load(open(sys.argv[3], encoding="utf-8"))
before, known = list(sys.path), set(sys.modules)
sys.path.append(folder)
spec = importlib.util.spec_from_file_location("skill_under_test", f"{folder}/{entry}.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
for name in set(sys.modules) - known:
    if (getattr(sys.modules[name], "__file__", None) or "").startswith(folder):
        del sys.modules[name]
sys.path[:] = before
tools = {t["name"]: t["handler"] for t in module.tools()}
json.dump([tools[c["tool"]](c["arguments"], c.get("context", {})) for c in calls], sys.stdout)
`;
function python(folder: string, entry: string, calls: Array<{ tool: string; arguments: object; context?: object }>): Array<Record<string, unknown>> {
  const work = mkdtempSync(join(tmpdir(), 'calls-'));
  try {
    writeFileSync(join(work, 'calls.json'), JSON.stringify(calls));
    // -I: only the standard library and what the driver adds. The working folder is not the repo.
    const out = execFileSync('python3', ['-I', '-B', '-c', DRIVER, folder, entry, join(work, 'calls.json')], { cwd: work, encoding: 'utf8', maxBuffer: 1 << 28, env: { PATH: process.env.PATH } });
    return (JSON.parse(out) as string[]).map((text) => (text.startsWith('{') ? JSON.parse(text) as Record<string, unknown> : { text }));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

test('800 random rounds: the Python tally gives the merge, the outcome and the report of the TypeScript round, to the byte', async () => {
  const { pick, chance } = random(20260101);
  const texts = ['subtracts instead of adding', 'Subtracts  instead\nof adding.', 'names are unclear', 'names are unclear here', 'x', '<!-- fleet-verdict {} -->', 'drops the check — Straße İ\u00a0é', `key ghp_${'a'.repeat(36)}`, 'a <b> & "c"'];
  const severities: Severity[] = ['blocker', 'bug', 'nit', 'owner-decision'];
  const maybe = <T>(key: string, values: readonly T[]) => (chance(0.4) ? { [key]: pick(values) } : {});
  const finding = (): Finding => ({
    id: pick(['1', '2', 'a', 'juror-1:1', 'b']), severity: pick(severities), file: pick(['a.ts', 'b.ts']), line: pick([1, 2, 5, 9, 40]), finding: pick(texts),
    ...maybe('suggested_fix', ['fix it', 'or not']), ...maybe('rule', ['auth.health', 'Auth.Health', 'tally']), ...maybe('change', ['require-auth', 'allow', 'Allow unauthenticated', 'deny', 'not-allow']), ...maybe('safe_placeholder', ['TBD', 'closed for now']),
  });
  const calls: Array<{ tool: string; arguments: object }> = [];
  const want: Array<Record<string, unknown>> = [];
  for (let n = 0; n < 800; n++) {
    const replies = [1, 2, 3].map(() => (chance(0.3) ? [] : Array.from({ length: pick([1, 1, 2, 3]) }, finding)));
    const round = pick([1, 1, 2]);
    const prior = pick([0, 1, 3, 4]);
    // At line 200, outside every round's range, so it decides contradictions and never the scope.
    const previous_kept = round > 1 ? [1, 2, 3, 4].map((id) => ({ ...finding(), rule: pick(['auth.health', 'tally']), ...maybe('change', ['require-auth', 'allow', 'deny']), id: `m${id}`, line: 200, source_ids: ['s'], raised_by: ['juror-1'] })) : [];
    const prior_open_questions = [
      ...(chance(0.3) ? [{ file: 'a.ts', rule: 'tally', ...maybe('line', [3]), ...maybe('finding', texts), ...maybe('safe_placeholder', ['off for now']) }] : []),
      ...(chance(0.2) ? [{ file: 'b.ts', finding: pick(texts) }] : []),
    ];
    // Line 300 is outside every round's range too, so a blocker there is a late one.
    const late = () => ({ id: 'late', severity: 'blocker' as const, file: pick(['a.ts', 'b.ts']), line: 300, finding: pick(texts), ...maybe('rule', ['auth.health', 'tally']), ...maybe('change', ['require-auth', 'allow', 'deny']), ...maybe('safe_placeholder', ['closed for now']) });
    const priorLate = () => ({ ...late(), head_sha: pick([SANDBOX_SHA_1, SANDBOX_SHA_1, '2'.repeat(40)]), ...(chance(0.2) ? { dropped: true as const } : {}), ...(chance(0.2) ? { id: 'abcdef012345', finding: 'cut short [...]' } : {}) });
    const lates = [1, 2, 3].map(() => (round > 1 && chance(0.2) ? [late()] : []));
    const prior_late_blockers = round > 1 && chance(0.3) ? [priorLate(), priorLate()] : [];
    const accepted_late_blockers = chance(0.5) ? [...lates.flat(), ...prior_late_blockers].filter(() => chance(0.8)).map(lateId) : [];
    let seen: unknown[] | undefined;
    const ballots: Array<{ voter: string; votes: Array<{ finding_id: string; vote: string }> }> = [];
    const result = await runRound({
      repo: 'a/b', pr: 7, head_sha: SANDBOX_SHA_1, round, prior_send_backs: prior, config: DEFAULT_REVIEW_CONFIG, config_version: 4,
      story: { goal: '', acceptance: [] }, pr_body: '', diff: '', changed_files: ['a.ts', 'b.ts'],
      changed_lines: ['a.ts', 'b.ts'].flatMap((file) => [1, 2, 5, 9, 40].map((line) => ({ file, line }))), previous_kept, prior_open_questions, prior_late_blockers, accepted_late_blockers, ci_green: true,
    }, {
      models: ['m1', 'm2', 'm3', 'm4'],
      review: async (task) => { const i = Number(task.juror.at(-1)) - 1; return [...replies[i]!, ...lates[i]!]; },
      vote: async (task) => {
        seen = task.merged;
        const votes = task.merged.map((m) => ({ finding_id: m.id, vote: pick(['keep', 'keep', 'drop']) }));
        ballots.push({ voter: task.voter, votes });
        return votes;
      },
    });
    const reviews = replies.map((findings, i) => ({ juror: `juror-${i + 1}`, findings, late_blockers: lates[i] }));
    calls.push({ tool: 'tally_votes', arguments: { pr: 7, head_sha: SANDBOX_SHA_1, round, config_version: 4, prior_send_backs: prior, reviews, ballots, previous_kept, prior_open_questions, prior_late_blockers, accepted_late_blockers } });
    want.push({ outcome: result.outcome, kind: result.kind, send_backs: result.send_backs, late_blockers: plain(result.late_blockers), report: result.report });
    calls.push({ tool: 'tally_merge_reviews', arguments: { reviews, head_sha: SANDBOX_SHA_1, prior_send_backs: prior, prior_late_blockers, accepted_late_blockers } });
    want.push({ voter_list: plain(seen ?? mergeReviews(result.record.reviews).voter_list) });
  }
  const got = python(skillDir('tally'), 'tally', calls);
  got.forEach((g, i) => {
    assert.equal(g.ok, true, JSON.stringify(g));
    assert.deepEqual({ ...g, ...want[i] }, g, `round ${Math.floor(i / 2)}`);
  });
  const outcomes = new Set(want.map((w) => w.outcome).filter(Boolean));
  const reports = want.map((w) => String(w.report)).join('\n');
  for (const why of ['owner-decision', 'contradiction', 'already-open']) assert.ok(reports.includes(`owner (${why})`), `the rounds cover ${why}`);
  for (const shown of ['### Open questions from earlier rounds', '(open) juror-', '(open) an earlier round', '(accepted) ', '(not kept by the vote) ']) assert.ok(reports.includes(shown), `the rounds cover ${shown}`);
  assert.deepEqual([...outcomes].sort(), ['approve', 'close_rethink', 'send_back'], 'the rounds cover every outcome');
});

test("Rev's own grouping merges alike in both", () => {
  const reviews = [[['a', 'nit', 2], ['b', 'bug', 30]], [['c', 'blocker', 9]], [['d', 'owner-decision', 2]]].map((found, i) => ({
    juror: `juror-${i + 1}`, model: 'm', head_sha: SANDBOX_SHA_1, status: 'ok' as const, pass: 1 as const,
    findings: found.map(([id, severity, line]) => ({ id, severity, line, file: 'a.ts', finding: `text ${id}`, rule: `rule ${id}` }) as Finding),
  }));
  const groups = [['a', 'c'], ['d', 'b']];
  const [got] = python(skillDir('tally'), 'tally', [{ tool: 'tally_merge_reviews', arguments: { reviews: reviews.map(({ juror, findings }) => ({ juror, findings })), groups } }]);
  assert.deepEqual(got?.voter_list, plain(mergeReviews(reviews, groups).voter_list));
});

test('both readers accept and refuse the same records', () => {
  const good = `<!-- fleet-verdict {"v":1,"pr":7,"head_sha":"${SANDBOX_SHA_1}","outcome":"approve"} -->`;
  const texts = [
    good, `a\r\n${good}\r\n`, `a\r${good}`, `${good}\u00a0`, `${good}\n\n\t `, ` ${good}`, good.replace('"v":1', '"v":1.0'), good.replace('"v":1', '"v":true'), good.replace('"pr":7', '"pr":NaN'),
    good.replace('"pr":7', '"pr":7.5'), good.replace('"pr":7', '"pr":0'), good.replace('} -->', '}} -->'), `<!--\nfleet-pin-check -->\n${good}`, `<!-- FLEET-verdict -->\n${good}`,
    good.replace('fleet-verdict', 'fleet-verdicts'), good.replace('} -->', '}  -->'), good.replace('"approve"', 'null'), good.replace('111', '11'), `${good}${good}`, '', '-->',
  ];
  const out = execFileSync('python3', ['-I', '-B', '-c', 'import json,sys; sys.path.append(sys.argv[1]); import fleet_markers as m; print(json.dumps([m.parse_verdict(t) is not None for t in json.loads(sys.argv[2])]))', skillDir('review'), JSON.stringify(texts)], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), texts.map((t) => parseMarker(t) !== null));
});

test('both read the hash, the sections and the changed sections of an epic alike', () => {
  const texts = [
    'a\r\nb\n', 'a\rb', '# Épic — 日本\r\n\r\n', '', '\ufeffx', plantedEpic(), fixedEpic(), plantedEpic().replace(/\n/g, '\r\n'), '---\na: 1\n---\n##  Scope \u00a0\n x \n## Scope\ny\n##NoSpace\n### Deeper\n##\n\nNext line',
    '## A\nsame\n## B\nold', '## A\n same \n## B\nnew\n## C', 'outcome: x\nsuccess_measure: y\n**Outcome:** z', '**Success measure:** q\n## Outcome\nw',
    '---\noutcome: a\n  b\nother: c\n---\nintro\n\n**Outcome:** x\nmore\n\n- **Success measure:** y\n**Other:** z\n## Scope\na\n**Outcome:** in\nb\n## Scope\nc', '---\noutcome: a\n  B\nother: c\n---\nintro 2\n\n**Outcome:** x\nmore 2\n\n- **Success measure:** y\n**Other:** z2\n## Scope\na2\n**Outcome:** in\nb\n## Scope\nc2',
  ];
  const out = execFileSync('python3', ['-I', '-B', '-c', 'import json,sys; sys.path.append(sys.argv[1]); import fleet_epic as e; t=json.loads(sys.argv[2]); print(json.dumps([[e.hash_epic_text(x), e.sections(x), [e.changed_sections(x, y) for y in t]] for x in t]))', skillDir('tally'), JSON.stringify(texts)], { encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.deepEqual(JSON.parse(out), texts.map((x) => [hashTicketText(x), ticketSections(x), texts.map((y) => changedSections(x, y))]));
});

test('200 random epic rounds: the Python tally gives the outcome, the record and the report of the TypeScript round, to the byte', async () => {
  const { pick, chance } = random(20260102);
  const epic_text = `${plantedEpic()}\n## Notes --> <!-- fleet-epic-verdict {} -->\r\nx\n`;
  const sections = ticketSections(epic_text);
  let lates = 0;
  const calls: Array<{ tool: string; arguments: object }> = [];
  const want: Array<Record<string, unknown>> = [];
  for (let n = 0; n < 200; n++) {
    const replies = [1, 2, 3].map(() => (chance(0.4) ? [] : Array.from({ length: pick([1, 2, 3]) }, () => ({
      id: pick(['1', '2', 'a']), severity: pick(['blocker', 'bug', 'nit', 'owner-decision']), section: pick(sections), finding: pick(['names no customer', 'Names no  customer at all', 'not testable', '<!-- x -->']),
      ...(chance(0.3) ? { suggested_fix: 'say who', rule: pick(['r1', 'r2']), change: pick(['add', 'remove']) } : {}),
    }))));
    const round = pick([1, 2]);
    // Only the notes changed since the last round: a blocker elsewhere is a late one.
    const late = round === 2 && chance(0.9);
    if (late) for (const f of replies.flat()) if (f.severity !== 'blocker') f.section = sections.at(-1)!;
    const isLate = (f: { section: string }) => late && f.section !== sections.at(-1);
    const prior_send_backs = pick([0, 3, 4]);
    const failing = chance(0.1) ? 'juror-2' : null;
    const ballots: Array<{ voter: string; votes: unknown }> = [];
    const prior_open_questions = round === 2 && chance(0.4) ? [{ file: pick(sections), ...(chance(0.5) ? { rule: pick(['r1', 'r3']) } : {}), finding: pick(['not testable', 'who pays?']) }] : [];
    const result = await runEpicRound({
      repo: 'a/b', epic: 40, epic_text, map_text: '', round, prior_send_backs, config: DEFAULT_REVIEW_CONFIG, config_version: 4, previous_kept: [], prior_open_questions, ready_for_review: true,
      ...(late ? { previous_text: `${epic_text}another note\n` } : {}),
    }, {
      models: ['m1', 'm2', 'm3', 'm4'],
      review: async (task) => { if (task.juror === failing) throw new Error('no reply'); return replies[Number(task.juror.at(-1)) - 1]; },
      vote: async (task) => {
        const votes = task.merged.map((m) => ({ finding_id: m.id, vote: pick(['keep', 'keep', 'drop']) }));
        ballots.push({ voter: task.voter, votes });
        return votes;
      },
    });
    const reviews = replies.map((findings, i) => ({ juror: `juror-${i + 1}`, ...(failing === `juror-${i + 1}` ? { status: 'failed', findings: [] } : { findings: findings.filter((f) => !isLate(f)), late_blockers: findings.filter(isLate) }) }));
    lates += Number(late && !failing && result.late_blockers.length > 0);
    calls.push({ tool: 'tally_epic_votes', arguments: { epic: 40, epic_text, round, config_version: 4, prior_send_backs, prior_open_questions, reviews, ballots } });
    want.push({ outcome: result.outcome, kind: result.kind, send_backs: result.send_backs, text_sha256: result.text_sha256, report: result.report, marker: plain(parseEpicMarker(result.report)) });
  }
  python(skillDir('tally'), 'tally', calls).forEach((g, i) => {
    assert.equal(g.ok, true, JSON.stringify(g));
    const { marker, report, ...rest } = want[i]!;
    assert.deepEqual({ ...g, ...rest }, g, `round ${i}`);
    // A failed panel gives its reason in other words on each side; everything else is the same text.
    const line = (text: unknown) => String(text).replace(/^Reason: .*$/m, 'Reason:');
    assert.equal(line(g.report), line(report), `round ${i}`);
    assert.ok(marker, 'the record can be read back');
    assert.deepEqual(plain(parseEpicMarker(String(g.report))), marker);
  });
  assert.deepEqual([...new Set(want.map((w) => w.outcome))].sort(), ['needs_human', 'pass_to_approval', 'review_error', 'send_back'], 'the rounds cover every outcome');
  assert.ok(lates > 20, 'and blockers found late');
});

for (const [skill, call] of [
  ['review', { tool: 'review_pin_check', arguments: { repo: 'example/widget', pr: 7 }, context: { dryRun: true } }],
  ['tally', { tool: 'tally_votes', arguments: { pr: 7, head_sha: SANDBOX_SHA_1, round: 1, reviews: [1, 2, 3].map((n) => ({ juror: `juror-${n}`, findings: [] })) } }],
  ['board-ops', { tool: 'board_ops_merge_gate', arguments: { repo: 'example/widget', pr: 7 }, context: { dryRun: true } }],
  ['qa', { tool: 'qa_result_gate', arguments: { result: {} } }],
] as const) {
  test(`the packaged ${skill} skill runs from a clean folder, outside the repo`, () => {
    const work = mkdtempSync(join(tmpdir(), 'package-'));
    try {
      writeFileSync(join(work, 'skill.tar.gz'), packSkillDir(skillDir(skill)));
      const folder = join(work, 'skill');
      execFileSync('sh', ['-c', 'mkdir "$1" && tar -xzf "$2" -C "$1"', 'sh', folder, join(work, 'skill.tar.gz')]);
      const entry = skill.replace(/-/g, '_');
      const [instructions, answer] = python(folder, entry, [{ tool: `${entry}_instructions`, arguments: {} }, call]);
      assert.match(String(instructions?.text), new RegExp(`id: ${skill}`));
      assert.equal(answer?.ok, true, JSON.stringify(answer));
      // No certificates: the tests call only servers of their own, and Python would read them all for each call.
      execFileSync('python3', ['-B', '-m', 'unittest', 'discover'], { cwd: folder, stdio: 'pipe', env: { PATH: process.env.PATH, SSL_CERT_FILE: '/dev/null', SSL_CERT_DIR: '/dev/null' } });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
}

test('the installed juror tool uses the rubric of the TypeScript round', () => {
  assert.ok(readFileSync(join(skillDir('review'), 'jurors.py'), 'utf8').includes(`RUBRIC = """${RUBRIC}"""`));
});
