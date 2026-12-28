// Tessa refreshes the deployment record before testing and releases the pull request's turn afterwards
// (docs/thanos-environments.md section 6). A stand-in for the Thanos command line records what she runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTessaOnEnvironment, type EnvironmentRunInput } from '../src/environment.ts';
import { releaseTurn, THANOS_CLI } from '../src/thanos.ts';

const SHA = 'c'.repeat(40);
const story = readFileSync(new URL('../fixtures/story-notes.md', import.meta.url), 'utf8');

/** A state directory with a recorded environment, and a stand-in CLI. `behaviour` is JavaScript run by the stand-in. */
function setup(behaviour = '') {
  const dir = mkdtempSync(join(tmpdir(), 'tessa-turn-'));
  mkdirSync(join(dir, 'environments', 'notes', 'deployments'), { recursive: true });
  writeFileSync(join(dir, 'environments', 'notes.json'), JSON.stringify({ product: 'notes', environment: 'test', cloud: 'local' }));
  const cli = join(dir, 'thanos.mjs');
  const log = join(dir, 'calls.txt');
  writeFileSync(cli, `import { appendFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
${behaviour}
if (args[0] === 'turn') console.log(JSON.stringify({ released: true, detail: 'released the test environment' }));
`);
  const input: EnvironmentRunInput = { stateDir: dir, product: 'notes', storyMarkdown: story, story: 1, repo: 'o/r', pr: 7, head_sha: SHA, artifact_dir: join(dir, 'out'), thanos_cli: cli };
  const calls = () => { try { return readFileSync(log, 'utf8').trim().split('\n').map((l) => l.replace(` --state-dir ${dir}`, '')); } catch { return []; } };
  return { dir, input, calls, log };
}

const REFRESH = 'deployment --product notes --refresh';
const RELEASE = `turn release --product notes --pr 7 --sha ${SHA}`;

test('the record is refreshed before it is read, and the turn is released after the result is handed on', async () => {
  // The stand-in's refresh writes the record, so a result that mentions it proves the order.
  const { dir, input, calls, log } = setup();
  const record = join(dir, 'environments', 'notes', 'deployments', 'test.json');
  writeFileSync(input.thanos_cli!, readFileSync(input.thanos_cli!, 'utf8') + `if (args[0] === 'deployment') writeFileSync(${JSON.stringify(record)}, JSON.stringify({ status: 'failed', url: null, sha: '${SHA}', reason: 'fresh record' }));\n`);
  const out = await runTessaOnEnvironment({ ...input, post: () => { writeFileSync(log, 'posted\n', { flag: 'a' }); } });
  assert.match(out.environment.reason!, /fresh record/);
  assert.deepEqual(calls(), [REFRESH, 'posted', RELEASE]);
  assert.deepEqual(out.turn, { released: true, detail: 'released the test environment' });
});

test('the turn is released when handing on the result throws, and when the run itself throws', async () => {
  const posting = setup();
  await assert.rejects(runTessaOnEnvironment({ ...posting.input, post: () => { throw new Error('post failed'); } }), /post failed/);
  assert.equal(posting.calls().at(-1), RELEASE);
  const running = setup();
  await assert.rejects(runTessaOnEnvironment({ ...running.input, storyMarkdown: 'no header' }), /front matter/);
  assert.equal(running.calls().at(-1), RELEASE);
});

test('a refresh that fails is named in the refusal', async () => {
  const { input } = setup(`if (args[0] === 'deployment') { console.error('the deployment record could not be read from the state bucket: denied'); process.exit(1); }`);
  const out = await runTessaOnEnvironment(input);
  assert.equal(out.result.overall, 'fail');
  assert.match(out.environment.reason!, /no deployment by Thanos is recorded.*could not be refreshed: .*denied/);
});

test('a Thanos without turns, or one that fails, leaves the result alone and says so', async () => {
  const older = setup(`if (args[0] === 'turn') { console.error('usage: node thanos/cli.ts env set|env show ...'); process.exit(2); }`);
  const out = await runTessaOnEnvironment(older.input);
  assert.deepEqual(out.turn, { released: false, detail: 'this Thanos has no turns' });
  assert.equal(out.result.overall, 'fail');
  const broken = setup(`if (args[0] === 'turn') { console.error('the store does not answer'); process.exit(1); }`);
  assert.match((await runTessaOnEnvironment(broken.input)).turn!.detail, /not released: the store does not answer/);
});

test('the Thanos on this branch is accepted whether or not it has turns', async () => {
  const { dir } = setup();
  const r = await releaseTurn(THANOS_CLI, dir, 'notes', 7, SHA);
  assert.equal(r.released, false, r.detail);
  assert.match(r.detail, /this Thanos has no turns|nothing to release/);
});

test('Thanos is not asked about a product he has no record of', async () => {
  const { input, calls } = setup();
  await runTessaOnEnvironment({ ...input, product: 'other' });
  assert.deepEqual(calls(), []);
});
