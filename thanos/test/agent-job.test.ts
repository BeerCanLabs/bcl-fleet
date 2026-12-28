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
import { agentWorkflow, awsJobTrust, ciJobs, JOBS_TAG, WORKFLOWS, type JobSignIn, type WorkflowOptions } from '../src/agent-workflows.ts';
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

const awsRole: JobSignIn = { cloud: 'aws', roleArn: 'arn:aws:iam::123456789012:role/bcl-fleet-jobs', region: 'us-east-1' };
const google: JobSignIn = { cloud: 'gcp', provider: 'projects/123456/locations/global/workloadIdentityPools/github/providers/github', serviceAccount: 'thanos-job@my-project-1.iam.gserviceaccount.com', project: 'my-project-1' };
const opts = (signIn: JobSignIn = awsRole): WorkflowOptions => ({ tessaApp: 'acme-tessa', thanosApp: 'acme-thanos', signIn });
const called = (which: 'tessa' | 'thanos') => parse(readFileSync(join(import.meta.dirname, `../../.github/workflows/${which}-job.yml`), 'utf8'));
const step = (name: string) => called('thanos').jobs.run.steps.find((s: { name?: string }) => s.name === name);

test('a product\'s file only calls the fleet\'s workflow, with one input and the least access', () => {
  for (const [which, signIn] of [['tessa', awsRole], ['thanos', awsRole], ['thanos', google]] as const) {
    const w = parse(agentWorkflow(which, opts(signIn))); const job = w.jobs.fleet;
    assert.deepEqual([Object.keys(w.on), Object.keys(w.on.workflow_dispatch.inputs), w.permissions, Object.keys(w.jobs)], [['workflow_dispatch'], ['request'], {}, ['fleet']]);
    assert.deepEqual(job.permissions, which === 'tessa' ? { contents: 'read' } : { contents: 'read', 'id-token': 'write' });
    assert.equal(job.uses, `BeerCanLabs/bcl-fleet/.github/workflows/${which}-job.yml@${JOBS_TAG}`);
    assert.equal(job.steps, undefined);
    assert.equal(w.concurrency['cancel-in-progress'], false);
    // Every value it gives is an input the called workflow has.
    const takes = called(which).on.workflow_call.inputs;
    for (const k of Object.keys(job.with)) assert.ok(Object.hasOwn(takes, k), k);
    for (const [k, v] of Object.entries<{ required?: boolean }>(takes)) if (v.required) assert.ok(k in job.with, k);
  }
});

test('the fleet\'s workflows put nothing from outside into a command, pin what they use, and run only the fleet\'s code', () => {
  for (const which of ['tessa', 'thanos'] as const) {
    const w = called(which); const job = w.jobs.run;
    assert.deepEqual([Object.keys(w.on), w.permissions], [['workflow_call'], {}]);
    assert.deepEqual(job.permissions, which === 'tessa' ? { contents: 'read' } : { contents: 'read', 'id-token': 'write' });
    assert.match(job.if, /^github\.actor == format\('\{0\}\[bot\]', inputs\.app\) && github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)$/);
    for (const s of job.steps) {
      if (s.uses) assert.match(s.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/);
      if (s.run) { assert.doesNotMatch(s.run, /\$\{\{/); if (/curl .*-o/.test(s.run)) assert.match(s.run, /sha256sum -c -/); }
    }
    assert.deepEqual(job.steps.filter((s: { uses?: string }) => s.uses?.startsWith('actions/checkout')).map((s: { with: object }) => s.with),
      [{ repository: 'BeerCanLabs/bcl-fleet', ref: `refs/tags/${JOBS_TAG}`, path: 'fleet', 'persist-credentials': false }]);
    assert.doesNotMatch(JSON.stringify(w), /secrets\.|vars\./);
  }
});

test('the AWS sign-in puts temporary keys in the job\'s environment and masks each one', () => {
  const s = step('AWS access for one hour');
  const dir = mkdtempSync(join(tmpdir(), 'sign-in-'));
  const tool = (n: string, body: string) => { writeFileSync(join(dir, n), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, n), 0o755); };
  tool('curl', `echo "$@" > ${dir}/curl.args; echo '{"value":"the.jwt"}'`);
  tool('aws', `echo "$@" > ${dir}/aws.args; echo '{"AccessKeyId":"ID1","SecretAccessKey":"S/2+=","SessionToken":"T3=="}'`);
  const env = { PATH: `${dir}:${process.env.PATH}`, GITHUB_ENV: join(dir, 'env'), ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/t?v=1', ROLE: 'arn:aws:iam::123456789012:role/bcl-fleet-jobs', AWS_REGION: 'us-east-1' };
  const r = spawnSync('bash', ['-e', '-c', s.run], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), 'AWS_ACCESS_KEY_ID=ID1\nAWS_SECRET_ACCESS_KEY=S/2+=\nAWS_SESSION_TOKEN=T3==\nAWS_REGION=us-east-1\n');
  for (const v of ['the.jwt', 'ID1', 'S/2+=', 'T3==']) assert.ok(r.stdout.includes('::add-mask::' + v));
  assert.match(readFileSync(join(dir, 'curl.args'), 'utf8'), /https:\/\/gh\.example\/t\?v=1&audience=sts\.amazonaws\.com/);
  assert.match(readFileSync(join(dir, 'aws.args'), 'utf8'), /assume-role-with-web-identity --role-arn arn:aws:iam::123456789012:role\/bcl-fleet-jobs .*--duration-seconds 3600/);
});

test('a value that could change a workflow is refused, and the cloud lets in exactly the workflow that products call', () => {
  for (const over of [{ thanosApp: 'x[bot]' }, { thanosApp: "x' || true" }, { signIn: { ...awsRole, roleArn: 'arn:aws:iam::1:role/x; id' } }, { signIn: { ...google, project: 'x"' } }] as Array<Partial<WorkflowOptions>>) {
    assert.throws(() => agentWorkflow('thanos', { ...opts(), ...over }), /not usable/, JSON.stringify(over));
  }
  assert.deepEqual(ciJobs(REPO, 'main'), { tessa: { repository: REPO, workflow: 'fleet-tessa.yml', ref: 'main' }, thanos: { repository: REPO, workflow: 'fleet-thanos.yml', ref: 'main' } });
  assert.equal(WORKFLOWS.thanos, '.github/workflows/fleet-thanos.yml');
  const trust = JSON.stringify(awsJobTrust('123456789012', '4242', '777'));
  assert.ok(trust.includes(`"token.actions.githubusercontent.com:job_workflow_ref":"BeerCanLabs/bcl-fleet/.github/workflows/thanos-job.yml@refs/tags/${JOBS_TAG}"`));
  assert.match(trust, /repository_owner_id":"4242".*actor_id":"777"/);
  assert.doesNotMatch(trust, /StringLike|\*/);
  assert.throws(() => awsJobTrust('123456789012', 'example-org', '777'), /organization/);
});

test('the setup page for AWS has exactly the trust that the fleet expects', () => {
  const page = readFileSync(join(import.meta.dirname, '../../docs/it/cloud-access-for-ci-jobs-aws.md'), 'utf8');
  const given = /```json\n([\s\S]*?)```/.exec(page)![1]!.replace('<ACCOUNT>', '123456789012').replace('<ORGANIZATION ID>', '4242').replace('<THANOS ID>', '777');
  assert.deepEqual(JSON.parse(given), awsJobTrust('123456789012', '4242', '777'));
});
