// The deploy job takes over a finished build (docs/thanos-environments.md section 4a, "The trust boundary"): what was
// built is read from CodeBuild's record, the output is checked against CodeBuild's checksum, and the image is pushed
// as data. Stand-in AWS and crane programs only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { validateEnvironment, writeEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { pushVerifiedImage, readBuild, verifyBuild } from '../src/handoff.ts';
import { packTool } from '../src/tool.ts';
import { run, type Exec } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const SHA = '1'.repeat(40);
const DIGEST = 'sha256:' + '9'.repeat(64);
const BUILD_ID = 'arn:aws:codebuild:us-east-1:123456789012:build/bcl-notes-test-build:0a1b2c3d-0000-4000-8000-000000000001';
const LOCATION = 'arn:aws:s3:::bcl-notes-test-fleet-state/untrusted-builds/0a1b2c3d-0000-4000-8000-000000000001/image.zip';
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-handoff-')));
const env = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' }).record as EnvironmentRecord;
const want = { project: 'bcl-notes-test-build', repo: 'example-org/notes', branch: 'main' };
const good = {
  arn: BUILD_ID, projectName: 'bcl-notes-test-build', buildStatus: 'SUCCEEDED', sourceVersion: 'pr/7', resolvedSourceVersion: SHA,
  source: { type: 'GITHUB', location: 'https://github.com/example-org/notes.git' }, artifacts: { location: LOCATION, sha256sum: 'a'.repeat(64) },
};

test('a build is accepted only as what CodeBuild says it is', () => {
  assert.deepEqual(verifyBuild(env, good, want), { sha: SHA, pr: 7, artifact: 's3://' + LOCATION.slice('arn:aws:s3:::'.length), artifactSha256: 'a'.repeat(64) });
  assert.equal(verifyBuild(env, { ...good, sourceVersion: `pr/7^{${SHA}}` }, want).pr, 7);
  for (const v of ['main', 'refs/heads/main', `refs/heads/main^{${SHA}}`, SHA]) assert.equal(verifyBuild(env, { ...good, sourceVersion: v }, want).pr, undefined, v);
  const bad: Array<[string, object, RegExp]> = [
    ['another project', { projectName: 'other' }, /not bcl-notes-test-build/],
    ['a failed build', { buildStatus: 'FAILED' }, /status is FAILED/],
    ['another repository', { source: { location: 'https://github.com/someone/notes.git' } }, /not the repository/],
    ['another branch', { sourceVersion: 'refs/heads/feature' }, /neither a pull request nor the branch main/],
    ['no commit', { resolvedSourceVersion: 'main' }, /which commit/],
    ['output elsewhere', { artifacts: { location: 'arn:aws:s3:::bcl-notes-test-fleet-state/tools/x', sha256sum: 'a'.repeat(64) } }, /build area/],
    ['no checksum', { artifacts: { location: LOCATION } }, /no checksum/],
  ];
  for (const [name, change, why] of bad) assert.throws(() => verifyBuild(env, { ...good, ...change }, want), why, name);
});

function zipOf(dir: string, make: (d: string) => void): { file: string; sha256: string } {
  mkdirSync(dir, { recursive: true });
  make(dir);
  const file = dir + '.zip';
  const r = spawnSync('python3', ['-c', 'import sys,os,zipfile\nz=zipfile.ZipFile(sys.argv[2],"w")\nfor n in os.listdir(sys.argv[1]): z.write(os.path.join(sys.argv[1],n),n)\nz.close()', dir, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return { file, sha256: createHash('sha256').update(readFileSync(file)).digest('hex') };
}

test('the image is pushed only when the output matches the checksum, and is deployed by digest', async () => {
  const dir = tmp();
  const zip = zipOf(join(dir, 'good'), (d) => { writeFileSync(join(d, 'bcl-image.tar'), 'image data'); writeFileSync(join(d, 'other.txt'), 'x'); });
  const other = zipOf(join(dir, 'other'), (d) => writeFileSync(join(d, 'bcl-image.tar'), 'another build'));
  const pushed: string[] = [];
  const exec = (served: string): Exec => async (cmd, args, opts) => {
    if (cmd === 'aws') { writeFileSync(args[3]!, readFileSync(served)); return { code: 0, stdout: '', stderr: '', missing: false }; }
    if (cmd === 'crane') { pushed.push(readFileSync(args[1]!, 'utf8') + ' -> ' + args[2]); return { code: 0, stdout: '123456789012.dkr.ecr.us-east-1.amazonaws.com/bcl-notes-test@' + DIGEST + '\n', stderr: '', missing: false }; }
    return run(cmd, args, opts);
  };
  const v = { sha: SHA, pr: 7, artifact: 's3://b/k', artifactSha256: zip.sha256 };
  assert.equal(await pushVerifiedImage(env, v, exec(zip.file)), '123456789012.dkr.ecr.us-east-1.amazonaws.com/bcl-notes-test@' + DIGEST);
  assert.deepEqual(pushed, ['image data -> 123456789012.dkr.ecr.us-east-1.amazonaws.com/bcl-notes-test:' + SHA]);
  await assert.rejects(pushVerifiedImage(env, v, exec(other.file)), /does not match the checksum/);
  // An archive can hold a link instead of a file; some unzip programs create it. It is not followed.
  const links: Exec = async (cmd, args, opts) => {
    if (cmd !== 'unzip') return exec(zip.file)(cmd, args, opts);
    symlinkSync('/etc/hostname', join(args[args.length - 1]!, 'bcl-image.tar'));
    return { code: 0, stdout: '', stderr: '', missing: false };
  };
  await assert.rejects(pushVerifiedImage(env, v, links), /no image file/);
  const none = zipOf(join(dir, 'none'), (d) => writeFileSync(join(d, 'bcl-image.tar'), ''));
  assert.equal(await pushVerifiedImage(env, { ...v, artifactSha256: none.sha256 }, exec(none.file)), undefined, 'a version without a Dockerfile');
  assert.equal(pushed.length, 1);
});

test('a build id that is not one is refused before any cloud call', async () => {
  const none: Exec = async () => { throw new Error('no cloud call expected'); };
  for (const id of ['', 'x', 'a:b; rm', '--ids']) await assert.rejects(readBuild(env, id, want, none), /must be a CodeBuild build id/);
});

test('the packed deploy tool is the same bytes every time and deploys a pull request build on its own, outside any checkout', async () => {
  const a = packTool();
  assert.equal(a.sha256, packTool().sha256);
  assert.equal(createHash('sha256').update(a.bytes).digest('hex'), a.sha256);
  const dir = tmp();
  writeFileSync(join(dir, 'tool.tgz'), a.bytes);
  mkdirSync(join(dir, 'tool'));
  assert.equal(spawnSync('tar', ['-xzf', join(dir, 'tool.tgz'), '-C', join(dir, 'tool')]).status, 0);

  // The running product, as the deployed task would answer.
  const app = createServer((_q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ database: 'reachable', sha: SHA })); });
  await new Promise<void>((r) => app.listen(8080, '127.0.0.1', () => r()));
  const zip = zipOf(join(dir, 'out'), (d) => writeFileSync(join(d, 'bcl-image.tar'), 'image data'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'build.json'), JSON.stringify({ builds: [{ ...good, artifacts: { location: LOCATION, sha256sum: zip.sha256 } }] }));
  writeFileSync(join(bin, 'aws'), `#!/bin/bash
echo "$*" >> ${dir}/aws.log
case "$*" in
  "s3api get-object"*) if [ -f ${dir}/turn.json ]; then cp ${dir}/turn.json "$7"; echo '{"ETag":"\\"1\\""}'; else echo 'An error occurred (NoSuchKey)' >&2; exit 254; fi ;;
  "s3api put-object"*) cp "$8" ${dir}/turn.json; echo '{}' ;;
  "codebuild batch-get-builds"*) cat ${dir}/build.json ;;
  "s3 cp s3://bcl-notes-test-fleet-state/untrusted-builds/"*) cp ${zip.file} "$4" ;;
  "s3 cp "*) cp "$3" ${dir}/published.json ;;
  *describe-task-definition*) echo '{"taskDefinition":{"containerDefinitions":[{"image":"old"}]}}' ;;
  *register-task-definition*) echo '{"taskDefinition":{"taskDefinitionArn":"arn:td:2"}}' ;;
  *list-tasks*) echo '{"taskArns":["t1"]}' ;;
  *describe-tasks*) echo '{"tasks":[{"attachments":[{"details":[{"name":"networkInterfaceId","value":"eni-1"}]}]}]}' ;;
  *describe-network-interfaces*) echo 127.0.0.1 ;;
esac
`);
  writeFileSync(join(bin, 'crane'), `#!/bin/bash\necho "$3@${DIGEST}"\n`);
  for (const f of ['aws', 'crane']) chmodSync(join(bin, f), 0o755);
  const state = switchedOn(join(dir, 'state'));
  // The record names a credential that only exists where Thanos runs; the job uses its own identity.
  await writeEnvironment(state, { ...env, credentialRef: 'keymaster:thanos/aws-role' });
  await writeInfra(state, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  try {
    const child = spawn(process.execPath, [join(dir, 'tool', 'thanos', 'cli.ts'), 'deploy-build', '--product', 'notes', '--build-id', BUILD_ID, '--build-project', want.project, '--repo', want.repo, '--branch', 'main', '--take-turn', '--allow-real-cloud'],
      { cwd: dir, env: { PATH: bin + ':' + process.env.PATH, BCL_FLEET_STATE_DIR: state, CODEBUILD_BUILD_ID: 'bcl-notes-test-deploy:1' } });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise<number | null>((r) => child.on('close', r));
    assert.equal(code, 0, stdout + stderr);
    const r = JSON.parse(stdout) as { status: string; pr: number; sha: string; pullRequest: { posted: boolean } };
    assert.deepEqual([r.status, r.pr, r.sha, r.pullRequest.posted], ['deployed', 7, SHA, false]);
    const log = readFileSync(join(dir, 'aws.log'), 'utf8');
    assert.ok(log.includes(`bcl-notes-test@${DIGEST}`), 'the task runs the image by digest');
    // Tessa reads this record: the existing fields are unchanged.
    const published = JSON.parse(readFileSync(join(dir, 'published.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([published.product, published.environment, published.status, published.url, published.sha], ['notes', 'test', 'deployed', 'http://127.0.0.1:8080/', SHA]);
    assert.ok(log.includes('s3://bcl-notes-test-fleet-state/environments/notes/deployments/test.json'));
    assert.ok(log.includes('s3api put-object --bucket bcl-notes-test-fleet-state --key turns/test.json'), 'it took its turn');
    const turn = JSON.parse(readFileSync(join(dir, 'turn.json'), 'utf8')) as { phase: string; holder: unknown };
    assert.deepEqual([turn.phase, turn.holder], ['testing', { pr: 7, sha: SHA }]);
    assert.ok(!existsSync(join(dir, 'tool', 'portal')));
  } finally { app.close(); }
});
