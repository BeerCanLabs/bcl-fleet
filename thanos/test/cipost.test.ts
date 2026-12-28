// CI/CD deploys post the record on the pull request when it is known; deploy --pr without --repo says why not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { validateEnvironment } from '../src/record.ts';
import { awsBuildspec, gcpCloudBuild } from '../src/cicd.ts';
import { ciContext, repoFromUrl } from '../src/ci-context.ts';

const SHA = 'a'.repeat(40);
const sample = join(import.meta.dirname, '..', 'sample-product');
const cli = join(import.meta.dirname, '..', 'cli.ts');

test('CI context: CodeBuild pull request and push builds, Cloud Build, repository from a GitHub URL', () => {
  assert.equal(repoFromUrl('https://github.com/example-org/notes.git'), 'example-org/notes');
  assert.equal(repoFromUrl('https://github.com/example-org/notes'), 'example-org/notes');
  assert.deepEqual(ciContext({ CODEBUILD_BUILD_ID: 'b:1', CODEBUILD_SOURCE_REPO_URL: 'https://github.com/example-org/notes.git', CODEBUILD_WEBHOOK_TRIGGER: 'pr/12' }), { ci: true, system: 'codebuild', repo: 'example-org/notes', pr: 12 });
  assert.equal(ciContext({ CODEBUILD_BUILD_ID: 'b:1', CODEBUILD_SOURCE_REPO_URL: 'https://github.com/example-org/notes.git', CODEBUILD_WEBHOOK_TRIGGER: 'branch/main' }).pr, undefined);
  assert.deepEqual(ciContext({ BCL_CI_REPO: 'example-org/notes' }), { ci: true, system: 'cloud-build', repo: 'example-org/notes', pr: undefined });
  assert.equal(ciContext({}).ci, false);
  const { record } = validateEnvironment({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' });
  assert.match(gcpCloudBuild(record!, 'bcl-fleet', 'example-org/notes'), /BCL_CI_REPO=example-org\/notes/);
  // On AWS the repository is fixed when the job is created, and the pull request comes from CodeBuild's record of the
  // build (handoff.test.ts), so the deploy job reads neither from variables a build could have set.
  const aws = awsBuildspec(record!, { repo: 'example-org/notes' });
  assert.match(aws, /deploy-build .*--build-id "\$BCL_BUILD_ID" .*--repo example-org\/notes /);
  assert.doesNotMatch(aws, /--pr |CODEBUILD_WEBHOOK_TRIGGER/);
});

test('CI/CD deploy posts on the pull request when known; push build finds it by commit; --pr without --repo says why', async () => {
  const dir0 = mkdtempSync(join(tmpdir(), 'thanos-ghfake-'));
  const logFile = join(dir0, 'gh.log');
  const pullsFile = join(dir0, 'pulls.json');
  writeFileSync(pullsFile, '[]');
  const server = spawn(process.execPath, [join(import.meta.dirname, 'gh-fake-cipost.mjs'), logFile, pullsFile]);
  // Its port, said once it listens: a busy machine can take a while.
  const port = await new Promise<number>((done, failed) => {
    server.stdout.once('data', (d) => done(Number(String(d).trim())));
    server.once('exit', (code) => failed(new Error('the fake GitHub ended with ' + code)));
  });
  const dir = mkdtempSync(join(tmpdir(), 'thanos-cipost-'));
  const base: NodeJS.ProcessEnv = { ...process.env, THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + port, THANOS_GITHUB_TOKEN: 'tok' };
  for (const k of ['CODEBUILD_BUILD_ID', 'CODEBUILD_SOURCE_REPO_URL', 'CODEBUILD_WEBHOOK_TRIGGER', 'CODEBUILD_SOURCE_VERSION', 'BCL_CI_REPO', 'BCL_CI_PR_NUMBER']) delete base[k];
  const run = (args: string[], extra: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(process.execPath, [cli, ...args, '--state-dir', dir], { encoding: 'utf8', env: { ...base, ...extra } });
    return { code: r.status, json: r.stdout.trim() ? JSON.parse(r.stdout) : undefined, stderr: r.stderr };
  };
  try {
    run(['env', 'set', '--product', 'notes', '--cloud', 'local', '--environment', 'test']);
    run(['apply', '--product', 'notes']);
    const dep = ['deploy', '--product', 'notes', '--sha', SHA, '--build-dir', sample];

    // deploy --pr without --repo
    const noRepo = run([...dep, '--pr', '7']);
    assert.equal(noRepo.code, 0, noRepo.stderr);
    assert.equal(noRepo.json.pullRequest.posted, false);
    assert.match(noRepo.json.pullRequest.detail, /--repo <owner\/repo> was not given/);

    // CodeBuild pull request build
    const cb = run(dep, { CODEBUILD_BUILD_ID: 'b:1', CODEBUILD_SOURCE_REPO_URL: 'https://github.com/example-org/notes.git', CODEBUILD_WEBHOOK_TRIGGER: 'pr/7' });
    assert.equal(cb.json.pullRequest.posted, true, JSON.stringify(cb.json.pullRequest));
    assert.equal(cb.json.pr, 7);
    assert.ok(readFileSync(logFile,'utf8').includes('POST /repos/example-org/notes/issues/7/comments'));

    // Cloud Build push build, exactly one open pull request has the commit as head
    writeFileSync(pullsFile, JSON.stringify([{ number: 9, state: 'open' }]));
    const push = run(dep, { BCL_CI_REPO: 'example-org/notes' });
    assert.equal(push.json.pullRequest.posted, true, JSON.stringify(push.json.pullRequest));
    assert.equal(push.json.pr, 9);
    

    // push build, no open pull request: status posted, result says why no comment
    writeFileSync(pullsFile, '[]');
    const none = run(dep, { BCL_CI_REPO: 'example-org/notes' });
    assert.equal(none.json.pullRequest.posted, true);
    assert.match(none.json.pullRequest.detail, /no open pull request has commit/);

    // CI job that does not say the repository
    const unknown = run(dep, { BCL_CI_REPO: '' });
    assert.equal(unknown.json.pullRequest.posted, false);
    assert.match(unknown.json.pullRequest.detail, /did not say which repository/);

    // outside CI, neither flag: nothing posted and no pullRequest field, as before
    const plain = run(dep);
    assert.equal(plain.json.pullRequest, undefined);
  } finally {
    run(['destroy', '--product', 'notes']);
    server.kill();
  }
});
