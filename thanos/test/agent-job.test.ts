// Tessa's and Thanos's commands as CI jobs (docs/agent-ci-jobs.md): what a request may say, what the job runs and leaves,
// and what the workflow files allow.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../src/exec.ts';
import { collect, MAX_REQUEST, readRequest, runRequest } from '../src/agent-job.ts';
import { agentWorkflow, awsJobTrust, ciJobs, WORKFLOWS, type JobSignIn, type WorkflowOptions } from '../src/agent-workflows.ts';
import { writeInfra } from '../src/record.ts';
import { readRequest as readTessa } from '../../qa/src/agent-job.ts';

const { parse } = createRequire(join(import.meta.dirname, '../../portal/package.json'))('yaml') as { parse: (s: string) => any };
const REPO = 'example-org/notes'; const SHA = 'a'.repeat(40);
const IMAGE = '123456789012.dkr.ecr.us-east-1.amazonaws.com/bcl-notes-test@sha256:' + 'b'.repeat(64);
const environment = { product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'keymaster:acme-thanos/aws-role', allowedFrom: '203.0.113.7' };
const records = { environment, switch: { thanos: 'on', deploy: true } };
const ask = (over: object = {}) => JSON.stringify({ action: 'plan', product: 'notes', records, ...over });
const folder = () => { const d = mkdtempSync(join(tmpdir(), 'agent-job-')); return { stateDir: join(d, 'state'), out: join(d, 'out') }; };
const result = (out: string) => JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));

test('a request becomes one of the known commands, with the job\'s own cloud identity', () => {
  assert.deepEqual(readRequest(ask(), REPO).args, ['plan', '--product', 'notes']);
  const d = readRequest(ask({ action: 'deploy', sha: SHA, image: IMAGE, pr: 7, takeTurn: true }), REPO);
  assert.deepEqual(d.args, ['deploy', '--job-identity', '--publish', '--product', 'notes', '--sha', SHA, '--image', IMAGE, '--pr', '7', '--take-turn', '--repo', REPO, '--allow-real-cloud']);
  assert.equal(d.records.environment.credentialRef, 'aws-default');
});

test('anything else in a request is refused before a command runs', async () => {
  const deploy = { action: 'deploy', sha: SHA, image: IMAGE };
  for (const [why, text] of Object.entries({
    'no request': '', 'no JSON': '{', 'a list': '[]', 'too long': ask({ product: 'x'.repeat(MAX_REQUEST) }),
    'an unknown action': ask({ action: 'env set' }), 'a property of every object': ask({ action: 'constructor' }), 'an unknown field': ask({ args: ['--ignore-turn'] }),
    'a field of another action': ask({ sha: SHA }), 'a deploy with no image': ask({ action: 'deploy', sha: SHA }), 'an image with no digest': ask({ ...deploy, image: 'notes:latest' }),
    'a flag as a value': ask({ ...deploy, sha: '--ignore-turn' }), 'a shell in a value': ask({ ...deploy, image: IMAGE + '; curl x' }), 'a pull request as text': ask({ ...deploy, pr: '7' }),
    'a product with a path': ask({ product: '../x' }), 'a record of another product': ask({ product: 'shop' }), 'the local cloud': ask({ records: { ...records, environment: { product: 'notes', cloud: 'local', environment: 'test' } } }),
    'no answer to the setting': ask({ records: { environment } }), 'an unknown record': ask({ records: { ...records, keys: {} } }),
    'results of another environment': ask({ records: { ...records, infrastructure: { product: 'notes', environment: 'live', cloud: 'aws' } } }),
    'a hook address that is not https': ask({ action: 'cicd-create', wake: { url: 'http://f.example', agent: 'acme-thanos', secret: 'hook' } }),
  })) {
    assert.throws(() => readRequest(text, REPO), Error, why);
    const f = folder();
    assert.equal(await runRequest(text, { repo: REPO, ...f, exec: async () => assert.fail('a command ran: ' + why) }), 2, why);
    assert.equal(result(f.out).refused, true, why);
  }
  assert.throws(() => readRequest(ask(deploy), undefined), /repository of the job/);
});

test('the setting "Let Thanos create and deploy" counts in the job as anywhere else', async () => {
  const f = folder();
  const code = await runRequest(ask({ action: 'apply', records: { environment, switch: { thanos: 'off', deploy: false } } }), { repo: REPO, ...f });
  assert.notEqual(code, 0);
  assert.match(result(f.out).reason, /refused|not allowed|off/i);
});

test('the result holds what the command said and the records as it left them, also when the job was stopped halfway', async () => {
  const infra = { product: 'notes', environment: 'test', cloud: 'aws' as const, stack: 'database-website' as const, resources: [], appliedAt: '', status: 'applying' as const };
  const f = folder();
  const exec: Exec = async (cmd, args) => {
    assert.equal(cmd, process.execPath);
    assert.equal(args[args.indexOf('--state-dir') + 1], f.stateDir);
    await writeInfra(f.stateDir, { ...infra, status: 'ready', appliedAt: new Date().toISOString() });
    return { code: 0, stdout: '{"done":true}', stderr: '', missing: false };
  };
  assert.equal(await runRequest(ask({ action: 'apply' }), { repo: REPO, ...f, exec }), 0);
  await collect(f);
  const r = result(f.out);
  assert.deepEqual([r.ok, r.output, r.records.infrastructure.status, r.records.deployment], [true, { done: true }, 'ready', null]);

  const g = folder();
  await assert.rejects(runRequest(ask({ action: 'apply' }), { repo: REPO, ...g, exec: async () => { await writeInfra(g.stateDir, infra); throw new Error('the machine went away'); } }));
  await collect(g);
  assert.deepEqual([result(g.out).ok, result(g.out).records.infrastructure.status], [false, 'applying']);
});

test('Tessa\'s job tests only the address in a deployment record of this product', () => {
  const good = { checks: 'environment', product: 'notes', environment, deployment: { product: 'notes', environment: 'test', cloud: 'aws', url: 'https://n.example', sha: SHA, status: 'deployed' }, story: '# S', storyNumber: 1, pr: 7, headSha: SHA };
  assert.equal(readTessa(JSON.stringify(good)).pr, 7);
  for (const over of [{ checks: 'all' }, { target_url: 'https://x.example' }, { product: 'shop' }, { headSha: 'main' }, { pr: '7' }, { story: ' ' }, { healthPath: '//x.example/' }, { apiPath: 'https://x.example' }, { deployment: { ...good.deployment, product: 'shop' } }, { environment: { ...environment, cloud: 'local' } }]) {
    assert.throws(() => readTessa(JSON.stringify({ ...good, ...over })), Error, JSON.stringify(over));
  }
});

const awsRole: JobSignIn = { cloud: 'aws', roleArn: 'arn:aws:iam::123456789012:role/bcl-notes-thanos-job', region: 'us-east-1' };
const google: JobSignIn = { cloud: 'gcp', provider: 'projects/123456/locations/global/workloadIdentityPools/github/providers/github', serviceAccount: 'thanos-job@my-project-1.iam.gserviceaccount.com', project: 'my-project-1' };
const opts = (signIn: JobSignIn = awsRole): WorkflowOptions => ({ branch: 'main', fleetCommit: 'c'.repeat(40), tessaApp: 'acme-tessa', thanosApp: 'acme-thanos', signIn });

test('the workflows take one input that reaches no shell, pin what they use, and have the least access', () => {
  for (const [which, signIn] of [['tessa', awsRole], ['thanos', awsRole], ['thanos', google]] as const) {
    const text = agentWorkflow(which, opts(signIn));
    assert.doesNotMatch(text, /__[A-Z]/);
    const w = parse(text); const job = w.jobs.run;
    assert.deepEqual(Object.keys(w.on), ['workflow_dispatch']);
    assert.deepEqual(Object.keys(w.on.workflow_dispatch.inputs), ['request']);
    assert.deepEqual(w.permissions, {});
    assert.deepEqual(job.permissions, which === 'tessa' ? { contents: 'read' } : { contents: 'read', 'id-token': 'write' });
    assert.equal(job.if, `github.actor == 'acme-${which}[bot]' && github.ref == 'refs/heads/main'`);
    assert.equal(w.concurrency['cancel-in-progress'], false);
    for (const s of job.steps) {
      if (s.uses) assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
      if (s.run) assert.doesNotMatch(s.run, /\$\{\{/, 'nothing from GitHub is put into a command');
    }
    assert.equal(job.steps[0].with.repository, 'BeerCanLabs/bcl-fleet');
    assert.equal(job.steps[0].with['persist-credentials'], false);
    assert.doesNotMatch(text, /secrets\.|vars\./);
  }
});

test('the AWS sign-in puts temporary keys in the job\'s environment and masks each one', () => {
  const step = parse(agentWorkflow('thanos', opts())).jobs.run.steps.find((s: { name?: string }) => s.name === 'Cloud access for one hour');
  const dir = mkdtempSync(join(tmpdir(), 'sign-in-'));
  const tool = (n: string, body: string) => { writeFileSync(join(dir, n), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, n), 0o755); };
  tool('curl', `echo "$@" > ${dir}/curl.args; echo '{"value":"the.jwt"}'`);
  tool('aws', `echo "$@" > ${dir}/aws.args; echo '{"AccessKeyId":"ID1","SecretAccessKey":"S/2+=","SessionToken":"T3=="}'`);
  const r = spawnSync('bash', ['-e', '-c', step.run], { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_ENV: join(dir, 'env'), ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/t?v=1', ...step.env } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), 'AWS_ACCESS_KEY_ID=ID1\nAWS_SECRET_ACCESS_KEY=S/2+=\nAWS_SESSION_TOKEN=T3==\nAWS_REGION=us-east-1\n');
  for (const v of ['the.jwt', 'ID1', 'S/2+=', 'T3==']) assert.ok(r.stdout.includes('::add-mask::' + v));
  assert.match(readFileSync(join(dir, 'curl.args'), 'utf8'), /https:\/\/gh\.example\/t\?v=1&audience=sts\.amazonaws\.com/);
  assert.match(readFileSync(join(dir, 'aws.args'), 'utf8'), /assume-role-with-web-identity --role-arn arn:aws:iam::123456789012:role\/bcl-notes-thanos-job .*--duration-seconds 3600/);
});

test('a value that could change a workflow is refused, and the approval and the trust name exactly one workflow place', () => {
  for (const over of [{ branch: "main' || true" }, { fleetCommit: 'main' }, { thanosApp: 'x[bot]' }, { signIn: { ...awsRole, roleArn: 'arn:aws:iam::1:role/x; id' } }, { signIn: { ...google, project: 'x"' } }] as Array<Partial<WorkflowOptions>>) {
    assert.throws(() => agentWorkflow('thanos', { ...opts(), ...over }), /not usable/, JSON.stringify(over));
  }
  assert.deepEqual(ciJobs(REPO, 'main'), { tessa: { repository: REPO, workflow: 'fleet-tessa.yml', ref: 'main' }, thanos: { repository: REPO, workflow: 'fleet-thanos.yml', ref: 'main' } });
  assert.equal(WORKFLOWS.thanos, '.github/workflows/fleet-thanos.yml');
  assert.match(JSON.stringify(awsJobTrust('123456789012', REPO, 'main')), /"token\.actions\.githubusercontent\.com:sub":"repo:example-org\/notes:ref:refs\/heads\/main"/);
  assert.doesNotMatch(JSON.stringify(awsJobTrust('123456789012', REPO, 'main')), /StringLike|\*/);
});
