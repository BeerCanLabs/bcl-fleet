
// Independent review of PR #124: regression tests for the defects it found.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { validateEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { createCicdJob, cicdStatus, codebuildPolicy } from '../src/cicd-job.ts';
import { LIMITS, postDeployRecord } from '../src/pr-post.ts';
import type { Exec } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const SHA = 'c'.repeat(40);
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-review124-')));
function envOf(input: Record<string, unknown>): EnvironmentRecord {
  const { record, errors } = validateEnvironment(input);
  assert.deepEqual(errors, []);
  return record!;
}
const d = { product: 'notes', environment: 'test', cloud: 'local' as const, url: 'http://127.0.0.1:4000/', sha: SHA, deployedBy: 'thanos' as const, via: 'local' as const, status: 'deployed' as const, deployedAt: new Date().toISOString(), database: { engine: 'postgres', reachable: true } };

test('review #124: the CodeBuild role can list and describe the tasks and read the network interface the deploy uses to find the URL', () => {
  const env = envOf({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const policy = JSON.stringify(codebuildPolicy(env));
  for (const a of ['ecs:ListTasks', 'ecs:DescribeTasks', 'ec2:DescribeNetworkInterfaces']) assert.ok(policy.includes(a), a);
  assert.ok(!policy.includes('ec2:CreateNetworkInterface'));
});

test('review #124: GCP trigger uses the local generated file, not one of the repository; a trigger or webhook that cannot be created is reported failed; status reports a missing trigger', async () => {
  const dir = tmp();
  const gcp = envOf({ product: 'notes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' });
  const calls: string[] = [];
  let triggerFails = false;
  const fake: Exec = async (cmd, args) => {
    const a = args.join(' ');
    calls.push(a);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', missing: false });
    if (a.startsWith('auth list')) return ok('fake@example.com');
    if (a.startsWith('builds triggers')) return triggerFails || a.startsWith('builds triggers describe') ? { code: 1, stdout: '', stderr: 'NOT_FOUND', missing: false } : ok();
    return ok();
  };
  const ok = await createCicdJob(dir, gcp, { repo: 'example-org/notes', allowRealCloud: true }, fake);
  assert.equal(ok.status, 'created', ok.detail);
  assert.ok(calls.some((c) => c.startsWith('builds triggers import --source ' + dir)), calls.join('\n'));
  assert.doesNotMatch(readFileSync(join(dir, 'cicd/notes/trigger-bcl-notes-test-deploy.yaml'), 'utf8'), /filename:|gitFileSource:/);
  triggerFails = true;
  const bad = await createCicdJob(dir, gcp, { repo: 'example-org/notes', allowRealCloud: true }, fake);
  assert.equal(bad.status, 'failed', bad.detail);
  const st = await cicdStatus(dir, gcp, fake);
  assert.equal(st.status, 'missing', st.detail);

  const aws = envOf({ product: 'notes2', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const fakeAws: Exec = async (cmd, args) => {
    const a = args.join(' ');
    if (a.startsWith('sts get-caller-identity')) return { code: 0, stdout: '{"Account":"123456789012"}', stderr: '', missing: false };
    if (a.startsWith('codebuild batch-get-projects')) return { code: 0, stdout: '{"projects":[]}', stderr: '', missing: false };
    if (a.startsWith('codebuild create-webhook')) return { code: 255, stdout: '', stderr: 'OAuthProviderException', missing: false };
    return { code: 0, stdout: '{}', stderr: '', missing: false };
  };
  const w = await createCicdJob(dir, aws, { repo: 'example-org/notes', allowRealCloud: true }, fakeAws);
  assert.equal(w.status, 'failed', w.detail);
});

LIMITS.waitsMs = [0, 0];

test('a read of the pull request is tried again after a temporary error; a status and a comment are sent once', async () => {
  const seen: string[] = [];
  let fails: Array<number | 'cut'> = [];
  let failing = 'GET';
  const srv = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    seen.push(req.method!);
    const failed = req.method === failing ? fails.shift() : undefined;
    if (failed === 'cut') { res.writeHead(200, { 'content-length': '50' }); res.write('[]'); setTimeout(() => res.destroy(), 5); return; }
    res.writeHead(failed ?? (req.method === 'GET' ? 200 : 201), { 'content-type': 'application/json' });
    res.end(req.method === 'GET' ? '[]' : '{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const post = async (method: string, failed: typeof fails) => {
    seen.length = 0; failing = method; fails = [...failed];
    const r = await postDeployRecord('example-org/notes', 7, d, { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + (srv.address() as { port: number }).port, THANOS_GITHUB_TOKEN: 'tok' });
    return [r.posted, seen.filter((m) => m === 'GET').length, seen.filter((m) => m !== 'GET').join(' '), r.detail] as const;
  };
  try {
    const usual = (await post('GET', []))[1];
    assert.deepEqual((await post('GET', [502, 'cut'])).slice(0, 3), [true, usual + 2, 'POST POST']);
    assert.deepEqual((await post('GET', [403])).slice(0, 3), [false, 1, 'POST']);
    const [posted, reads, writes, detail] = await post('GET', ['cut', 'cut', 'cut']);
    assert.deepEqual([posted, reads, writes], [false, 3, 'POST']);
    assert.match(detail, /existing comments could not be read \(HTTP 200\)/, 'as before, when it was tried once');
    assert.deepEqual((await post('POST', [502])).slice(0, 3), [false, usual, 'POST POST'], 'the status is not sent again');
  } finally { srv.close(); }
});

test('review #124: when the existing comments cannot be listed, no new comment is posted', async () => {
  let posts = 0;
  const srv = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const send = (s: number, v: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    const p = new URL(req.url!, 'http://x').pathname;
    if (req.method === 'POST' && /\/statuses\//.test(p)) return send(201, {});
    if (req.method === 'GET' && p.endsWith('/comments')) return send(502, {});
    if (req.method === 'POST' && p.endsWith('/comments')) { posts++; return send(201, {}); }
    send(404, {});
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  try {
    const r = await postDeployRecord('example-org/notes', 7, d, { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + port, THANOS_GITHUB_TOKEN: 'tok' });
    assert.equal(r.posted, false);
    assert.match(r.detail, /existing comments could not be read/);
    assert.equal(posts, 0);
  } finally { srv.close(); }
});

test('review #124: when GitHub cannot be reached, deploy --repo still prints the deploy result and says the pull request was not posted', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = tmp();
  const cli = join(import.meta.dirname, '..', 'cli.ts');
  const runCli = (args: string[], extra: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args, '--state-dir', dir], { encoding: 'utf8', env: { ...process.env, ...extra } });
  runCli(['env', 'set', '--product', 'notes', '--cloud', 'local', '--environment', 'test']);
  runCli(['apply', '--product', 'notes']);
  try {
    const r = runCli(['deploy', '--product', 'notes', '--sha', SHA, '--build-dir', join(import.meta.dirname, '..', 'sample-product'), '--pr', '7', '--repo', 'example-org/notes'], { THANOS_GITHUB_API_URL: 'http://127.0.0.1:9', THANOS_GITHUB_TOKEN: 'tok' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const j = JSON.parse(r.stdout);
    assert.equal(j.status, 'deployed');
    assert.equal(j.pullRequest.posted, false);
    assert.match(j.pullRequest.detail, /could not be reached/);
  } finally {
    runCli(['destroy', '--product', 'notes']);
  }
});
