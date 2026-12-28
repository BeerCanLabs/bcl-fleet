// Tessa's and Thanos's commands as CI jobs (docs/agent-ci-jobs.md): what a request may say, what the job runs and leaves,
// and what the workflow files allow.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Exec } from '../src/exec.ts';
import { collect, GCP_POOL, GCP_PROVIDER, JOBS_ROLE, MAX_REQUEST, readRequest, runRequest, whereTo } from '../src/agent-job.ts';
import { agentWorkflow, awsJobTrust, ciJobs, gcpJobCondition, JOBS_TAG, WORKFLOWS } from '../src/agent-workflows.ts';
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
  assert.deepEqual(d.args, ['deploy', '--job-identity', '--publish', '--wait-minutes', '0', '--product', 'notes', '--sha', SHA, '--image', IMAGE, '--pr', '7', '--take-turn', '--repo', REPO, '--allow-real-cloud']);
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
  assert.deepEqual(r.before, { infrastructure: null, deployment: null, cicdJob: null }, 'what it started from');
  assert.deepEqual([r.ok, r.output, r.records.infrastructure.status, r.records.deployment], [true, { done: true }, 'ready', null]);

  const g = folder();
  await assert.rejects(runRequest(ask({ action: 'apply' }), { repo: REPO, ...g, exec: async () => { await writeInfra(g.stateDir, infra); throw new Error('the machine went away'); } }));
  await collect(g);
  assert.deepEqual([result(g.out).ok, result(g.out).records.infrastructure.status], [false, 'applying']);
  const h = folder(); // the sign-in failed, so nothing ran
  await collect(h);
  assert.match(result(h.out).reason, /stopped before the command started/);
});

test('Tessa\'s job tests only the address in a deployment record of this product', () => {
  const good = { checks: 'environment', product: 'notes', environment, deployment: { product: 'notes', environment: 'test', cloud: 'aws', url: 'https://n.example', sha: SHA, status: 'deployed' }, story: '# S', storyNumber: 1, pr: 7, headSha: SHA };
  assert.equal(readTessa(JSON.stringify(good)).pr, 7);
  for (const over of [{ checks: 'all' }, { target_url: 'https://x.example' }, { product: 'shop' }, { headSha: 'main' }, { pr: '7' }, { story: ' ' }, { healthPath: '//x.example/' }, { apiPath: 'https://x.example' }, { deployment: { ...good.deployment, product: 'shop' } }, { environment: { ...environment, cloud: 'local' } }]) {
    assert.throws(() => readTessa(JSON.stringify({ ...good, ...over })), Error, JSON.stringify(over));
  }
});

const called = (which: 'tessa' | 'thanos') => parse(readFileSync(join(import.meta.dirname, `../../.github/workflows/${which}-job.yml`), 'utf8'));
const step = (name: string) => called('thanos').jobs.run.steps.find((s: { name?: string }) => s.name === name);

test('a product\'s file only calls the fleet\'s workflow, with the least access, and Flo has the same text', () => {
  for (const which of ['tessa', 'thanos'] as const) {
    const w = parse(agentWorkflow(which)); const job = w.jobs.fleet;
    assert.deepEqual([Object.keys(w.on), Object.keys(w.on.workflow_dispatch.inputs), w.permissions, Object.keys(w.jobs)], [['workflow_dispatch'], ['request'], {}, ['fleet']]);
    assert.deepEqual(job.permissions, which === 'tessa' ? { contents: 'read' } : { contents: 'read', 'id-token': 'write' });
    assert.equal(job.uses, `BeerCanLabs/bcl-fleet/.github/workflows/${which}-job.yml@${JOBS_TAG}`);
    // Nothing is passed on: the called workflow reads what the run was started with.
    assert.deepEqual([job.steps, job.with, called(which).on.workflow_call], [undefined, undefined, null]);
    // Tessa's checks wait for a turn in the environment, not for each other: GitHub keeps only one waiting run and drops the rest.
    assert.deepEqual(w.concurrency, which === 'tessa' ? undefined : { group: 'fleet-thanos-${{ github.actor_id }}', 'cancel-in-progress': false });
  }
  const flo = spawnSync('python3', ['-c', 'import json, fleet_workflows; print(json.dumps(fleet_workflows.JOB_FILES))'], { cwd: join(import.meta.dirname, '../../skills/onboard-product'), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(flo.stdout), { 'fleet-tessa.yml': agentWorkflow('tessa'), 'fleet-thanos.yml': agentWorkflow('thanos') });
});

const google = { product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'keymaster:acme-thanos/gcp' };
const onGoogle = (projectNumber?: string) => ask({ records: { ...records, environment: { ...google, ...(projectNumber ? { projectNumber } : {}) } } });

test('a preview job works on the pull request it names, and its records come and go with it', async () => {
  const main = { ...google, projectNumber: '123456789012' };
  const infra = (environment: string, status = 'ready') => ({ product: 'notes', environment, cloud: 'gcp' as const, stack: 'database-website' as const, resources: [], appliedAt: '', status: status as 'ready' });
  const given = { environment: main, switch: records.switch, previewSettings: { enabled: true, max: 2, maxAgeHours: 24 }, previews: { 'pr-3': { infrastructure: infra('pr-3') } } };
  const up = (over: object = {}, rec: object = {}) => ask({ action: 'preview-up', pr: 7, sha: SHA, records: { ...given, ...rec }, ...over });
  assert.deepEqual(readRequest(up(), REPO).args, ['preview', 'up', '--wait-minutes', '0', '--product', 'notes', '--pr', '7', '--sha', SHA, '--allow-real-cloud']);
  assert.throws(() => readRequest(up({ sha: undefined }), REPO), /needs sha/);
  assert.throws(() => readRequest(up({}, { previews: { '../x': {} } }), REPO), /no preview/);
  assert.throws(() => readRequest(up({}, { previews: { 'pr-3': { infrastructure: infra('pr-4') } } }), REPO), /not about notes\/pr-3/);
  assert.throws(() => readRequest(ask({ records: { ...given } }), REPO), /plan does not take records.previews/);
  const f = folder();
  // It made pr-7 and, to have room, removed pr-3.
  await runRequest(up(), { repo: REPO, ...f, exec: async () => {
    await writeInfra(f.stateDir, infra('pr-7'));
    rmSync(join(f.stateDir, 'environments', 'notes', 'infra', 'pr-3.json'));
    return { code: 0, stdout: '{}', stderr: '', missing: false };
  } });
  await collect(f);
  const r = result(f.out);
  assert.deepEqual(r.before.previews, { 'pr-3': { infrastructure: infra('pr-3'), deployment: null } });
  assert.deepEqual([r.records.previews['pr-3'], r.records.previews['pr-7'].infrastructure.environment], [{ infrastructure: null, deployment: null }, 'pr-7']);
});

test('the Google Cloud sign-in turns GitHub\'s word into an hour of access, masks each token, and says why when Google refuses', () => {
  const s = step('Google Cloud access for one hour');
  assert.equal(s.if, "steps.cloud.outputs.gcp_provider != ''");
  const names = called('thanos').jobs.run.steps.map((x: { name?: string }) => x.name);
  assert.ok(names.indexOf('Terraform, for Google Cloud') < names.indexOf(s.name), 'nothing is downloaded while there is access');
  const dir = mkdtempSync(join(tmpdir(), 'google-'));
  const claims = { aud: 'https://iam.googleapis.com/p', sub: 'repo:x', job_workflow_ref: 'w', repository_owner_id: '4242', actor_id: '777' };
  const jwt = ['{}', JSON.stringify(claims), 'signature'].map((x) => Buffer.from(x).toString('base64url')).join('.');
  writeFileSync(join(dir, 'curl'), `#!/bin/bash
echo "$*" >> ${dir}/args
case "$*" in
  *gh.example*) echo '{"value":"${jwt}"}';;
  *sts.googleapis.com*) cat > ${dir}/sts; echo "$STS";;
  *iamcredentials*) cat > ${dir}/header; echo "$IAM";;
esac
`);
  chmodSync(join(dir, 'curl'), 0o755);
  const go = (STS: object, IAM: object) => {
    writeFileSync(join(dir, 'env'), ''); writeFileSync(join(dir, 'args'), '');
    const env = { PATH: `${dir}:${process.env.PATH}`, GITHUB_ENV: join(dir, 'env'), ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/t?v=1', PROVIDER: 'projects/1/p', ACCOUNT: 'jobs@p.iam.gserviceaccount.com', STS: JSON.stringify(STS), IAM: JSON.stringify(IAM) };
    return spawnSync('bash', ['-e', '-c', s.run], { encoding: 'utf8', env });
  };
  const r = go({ access_token: 'pool-token' }, { accessToken: 'hour-token' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const until = /^BCL_ACCESS_UNTIL=(.*)$/m.exec(readFileSync(join(dir, 'env'), 'utf8'))![1]!;
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), 'CLOUDSDK_AUTH_ACCESS_TOKEN=hour-token\nGOOGLE_OAUTH_ACCESS_TOKEN=hour-token\n' + `BCL_ACCESS_UNTIL=${until}\n`);
  assert.ok(Math.abs(Date.parse(until) - Date.now() - 58 * 60_000) < 60_000, until);
  for (const v of [jwt, 'pool-token', 'hour-token']) assert.deepEqual(r.stdout.split('\n').filter((l) => l.includes(v)), ['::add-mask::' + v]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sts'), 'utf8')), {
    audience: '//iam.googleapis.com/projects/1/p', subjectToken: jwt, grantType: 'urn:ietf:params:oauth:grant-type:token-exchange',
    requestedTokenType: 'urn:ietf:params:oauth:token-type:access_token', subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt', scope: 'https://www.googleapis.com/auth/cloud-platform',
  });
  assert.equal(readFileSync(join(dir, 'header'), 'utf8'), 'Authorization: Bearer pool-token\n');
  const args = readFileSync(join(dir, 'args'), 'utf8');
  assert.match(args, /&audience=https:\/\/iam\.googleapis\.com\/projects\/1\/p/);
  assert.match(args, /serviceAccounts\/jobs@p\.iam\.gserviceaccount\.com:generateAccessToken/);
  assert.doesNotMatch(args, new RegExp(`pool-token|${jwt}`), 'no token in the arguments of a program');
  const no = go({ error: 'unauthorized_client', error_description: 'The given credential is rejected by the attribute condition.' }, {});
  assert.deepEqual([no.status, /rejected by the attribute condition/.test(no.stdout), readFileSync(join(dir, 'env'), 'utf8')], [1, true, '']);
  const denied = go({ access_token: 'pool-token' }, { error: { message: "Permission 'iam.serviceAccounts.getAccessToken' denied" } });
  assert.deepEqual([denied.status, /getAccessToken' denied/.test(denied.stdout)], [1, true]);
});

test('in a Google Cloud job the real commands use the hour of access from the environment, for gcloud and for Terraform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gcp-job-')); const f = folder();
  const tool = (n: string, body: string) => { writeFileSync(join(dir, n), `#!/bin/bash\necho "${n} $CLOUDSDK_AUTH_ACCESS_TOKEN $GOOGLE_OAUTH_ACCESS_TOKEN $*" >> ${dir}/calls\n${body}\n`); chmodSync(join(dir, n), 0o755); };
  // With a token in the environment gcloud lists no account.
  tool('gcloud', 'case "$*" in "projects describe"*) echo my-project-1;; "auth "*) exit 0;; *) echo "NOT_FOUND: does not exist" >&2; exit 1;; esac');
  tool('terraform', 'case "$*" in *" plan "*) echo "  # google_cloud_run_v2_service.app will be created";; esac');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CLOUDSDK_AUTH_ACCESS_TOKEN: 'hour', GOOGLE_OAUTH_ACCESS_TOKEN: 'hour', GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_REPOSITORY: REPO };
  for (const [action, says] of [['check', /"status": ?"reachable"/], ['plan', /google_cloud_run_v2_service/]] as const) {
    writeFileSync(join(dir, 'event.json'), JSON.stringify({ inputs: { request: ask({ action, records: { ...records, environment: { ...google, projectNumber: '123456789012' } } }) } }));
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../agent-job.ts'), 'run', '--state-dir', f.stateDir, '--out', f.out], { encoding: 'utf8', env });
    const said = readFileSync(join(f.out, 'result.json'), 'utf8');
    assert.equal(r.status, 0, said + r.stderr);
    assert.match(said, says);
  }
  const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
  assert.ok(calls.some((c) => c.startsWith('terraform hour hour') && c.includes(' plan ')), calls.join('\n'));
  assert.ok(calls.every((c) => / hour hour /.test(c)), 'each program gets the same access');
});

test('a CI/CD job made from a job finds in the bucket everything it reads at its start', async () => {
  const infra = { product: 'notes', environment: 'test', stack: 'database-website', resources: [], appliedAt: '2026-12-28T12:00:00.000Z', status: 'ready' };
  for (const [cloud, env0] of [['gcp', { ...google, projectNumber: '123456789012' }], ['aws', environment]] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'cicd-job-')); const f = folder();
    const tool = (n: string, body: string) => { writeFileSync(join(dir, n), `#!/bin/bash\necho "$*" >> ${dir}/calls\n${body}\n`); chmodSync(join(dir, n), 0o755); };
    tool('gcloud', 'case "$*" in "projects describe"*) echo my-project-1;; *describe*) echo NOT_FOUND >&2; exit 1;; esac');
    tool('aws', 'case "$*" in "sts get-caller-identity"*) echo \'{"Account":"123456789012","Arn":"a"}\';; *) echo "{}";; esac');
    writeFileSync(join(dir, 'event.json'), JSON.stringify({ inputs: { request: ask({ action: 'switch-push', records: { ...records, environment: env0, infrastructure: { ...infra, cloud } } }) } }));
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CLOUDSDK_AUTH_ACCESS_TOKEN: 'hour', GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_REPOSITORY: REPO };
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../agent-job.ts'), 'run', '--state-dir', f.stateDir, '--out', f.out], { encoding: 'utf8', env });
    assert.equal(r.status, 0, readFileSync(join(f.out, 'result.json'), 'utf8') + r.stderr);
    const sent = readFileSync(join(dir, 'calls'), 'utf8').split('\n').flatMap((c) => /-fleet-state\/environments\/(\S+)/.exec(c)?.[1] ?? []);
    assert.deepEqual(sent.sort(), ['notes.json', 'notes/infra/test.json', 'notes/switch.json'], cloud);
  }
});

test('the setup page for Google Cloud has exactly the condition and the names that the fleet expects', () => {
  const page = readFileSync(join(import.meta.dirname, '../../docs/it/cloud-access-for-ci-jobs-gcp.md'), 'utf8');
  const given = /--attribute-condition "([^"]*)"/.exec(page)![1]!.replace('$ORG_ID', '4242').replace('$THANOS_ID', '777');
  assert.equal(given, gcpJobCondition('4242', '777'));
  assert.throws(() => gcpJobCondition("1' || true || '", '777'), /numbers/);
  for (const name of [`workload-identity-pools create ${GCP_POOL} `, `create-oidc ${GCP_PROVIDER} `, `service-accounts create ${JOBS_ROLE} `]) assert.ok(page.includes(name), name);
});

test('the programs read the request the run was started with, and refuse when there is none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'event-')); const f = folder();
  const go = (event: object) => {
    writeFileSync(join(dir, 'event.json'), JSON.stringify(event)); writeFileSync(join(dir, 'output'), '');
    const env = { ...process.env, GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_OUTPUT: join(dir, 'output'), GITHUB_REPOSITORY: REPO, REQUEST: ask({ product: 'shop' }) };
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../agent-job.ts'), 'where', '--state-dir', f.stateDir, '--out', f.out], { encoding: 'utf8', env });
    return [r.status, readFileSync(join(dir, 'output'), 'utf8').split('\n')[1]];
  };
  assert.deepEqual(go({ inputs: { request: ask() } }), [0, 'aws_region=us-east-1']);
  assert.deepEqual(go({}), [2, undefined]);
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../../qa/src/agent-job.ts'), '--out', f.out], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: join(dir, 'event.json'), GITHUB_REPOSITORY: REPO } });
  assert.equal(r.status, 2, r.stderr);
  assert.match(result(f.out).reason, /empty/);
});

test('the job signs in to the account in the checked record, and to no other place', () => {
  assert.equal(whereTo(ask(), REPO), 'aws_role=arn:aws:iam::123456789012:role/bcl-fleet-jobs\naws_region=us-east-1\n');
  assert.throws(() => whereTo(ask({ records: { ...records, environment: { ...environment, region: 'us-east-1\nx=y' } } }), REPO), /region/);
  assert.equal(whereTo(onGoogle('123456789012'), REPO), 'gcp_provider=projects/123456789012/locations/global/workloadIdentityPools/bcl-fleet-jobs/providers/github\ngcp_account=bcl-fleet-jobs@my-project-1.iam.gserviceaccount.com\n');
  assert.throws(() => whereTo(onGoogle(), REPO), /number of the Google Cloud project my-project-1 is not recorded/);
  assert.throws(() => whereTo(onGoogle('1/../2'), REPO), /projectNumber must be/);
  assert.equal(readRequest(onGoogle('123456789012'), REPO).records.environment.credentialRef, 'gcp-default');
});

test('the fleet\'s workflows put nothing from outside into a command, pin what they use, and run only the fleet\'s code', () => {
  for (const which of ['tessa', 'thanos'] as const) {
    const w = called(which); const job = w.jobs.run;
    assert.deepEqual([Object.keys(w.on), w.permissions], [['workflow_call'], {}]);
    assert.deepEqual(job.permissions, which === 'tessa' ? { contents: 'read' } : { contents: 'read', 'id-token': 'write' });
    // A run started again keeps the first starter's name, and the cloud asks for that name only. Any other calling file is refused too.
    assert.deepEqual(job.if.trim().split(/ &&\s+/), ["github.event_name == 'workflow_dispatch'", 'github.run_attempt == 1', "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)",
      `github.workflow_ref == format('{0}/.github/workflows/fleet-${which}.yml@{1}', github.repository, github.ref)`]);
    assert.doesNotMatch(JSON.stringify(job), /inputs\.|"REQUEST"/, 'the request comes from the record of the start and is in no log');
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
  // A name with ÿ and ? in it, so that the token has the letters - and _ that plain base64 has not.
  const claims = { aud: 'sts.amazonaws.com', sub: 'repo:x@1/yÿÿ??>>', job_workflow_ref: 'BeerCanLabs/bcl-fleet/w@refs/tags/t', repository_owner_id: '4242', actor_id: '777', actor: 'not shown' };
  const jwt = ['{}', JSON.stringify(claims), 'signature'].map((x) => Buffer.from(x).toString('base64url')).join('.');
  tool('curl', `echo "$@" > ${dir}/curl.args; echo '{"value":"${jwt}"}'`);
  tool('aws', `echo "$@" > ${dir}/aws.args; echo '{"AccessKeyId":"ID1","SecretAccessKey":"S/2+=","SessionToken":"T3=="}'`);
  const env = { PATH: `${dir}:${process.env.PATH}`, GITHUB_ENV: join(dir, 'env'), ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request', ACTIONS_ID_TOKEN_REQUEST_URL: 'https://gh.example/t?v=1', ROLE: 'arn:aws:iam::123456789012:role/bcl-fleet-jobs', AWS_REGION: 'us-east-1' };
  const r = spawnSync('bash', ['-e', '-c', s.run], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), 'AWS_ACCESS_KEY_ID=ID1\nAWS_SECRET_ACCESS_KEY=S/2+=\nAWS_SESSION_TOKEN=T3==\nAWS_REGION=us-east-1\n');
  const { actor: _actor, ...printed } = claims;
  assert.deepEqual(JSON.parse(/this job:\n(\{[\s\S]*?\n\})/.exec(r.stdout)![1]!), printed);
  assert.equal(r.stdout.split(jwt.split('.')[1]!).length, 2, 'the token is in the log only where it is masked');
  for (const v of [jwt, 'ID1', 'S/2+=', 'T3==']) assert.ok(r.stdout.includes('::add-mask::' + v));
  assert.match(readFileSync(join(dir, 'curl.args'), 'utf8'), /https:\/\/gh\.example\/t\?v=1&audience=sts\.amazonaws\.com/);
  assert.match(readFileSync(join(dir, 'aws.args'), 'utf8'), /assume-role-with-web-identity --role-arn arn:aws:iam::123456789012:role\/bcl-fleet-jobs .*--duration-seconds 3600/);
});

test('the approval and the cloud name exactly the workflow that products call', () => {
  assert.deepEqual(ciJobs(REPO, 'main'), { tessa: { repository: REPO, workflow: 'fleet-tessa.yml', ref: 'main' }, thanos: { repository: REPO, workflow: 'fleet-thanos.yml', ref: 'main' } });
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
