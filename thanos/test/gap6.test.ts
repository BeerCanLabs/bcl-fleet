// GA gap 6: PostgreSQL sample and local fake, CI/CD job creation, deploy record posted on the pull request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { validateEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { apply, destroy } from '../src/provision.ts';
import { deploy } from '../src/deploy.ts';
import { createCicdJob, cicdStatus, codebuildPolicy } from '../src/cicd-job.ts';
import { postDeployRecord, deployComment } from '../src/pr-post.ts';
import type { Exec } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const SHA = 'c'.repeat(40);
const sample = join(import.meta.dirname, '..', 'sample-product');
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-gap6-')));
function envOf(input: Record<string, unknown>): EnvironmentRecord {
  const { record, errors } = validateEnvironment(input);
  assert.deepEqual(errors, []);
  return record!;
}

test('sample product is built for the cloud hosting: Dockerfile, PostgreSQL settings', () => {
  assert.ok(existsSync(join(sample, 'Dockerfile')));
  const dockerfile = readFileSync(join(sample, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /EXPOSE 8080/);
  const server = readFileSync(join(sample, 'server.ts'), 'utf8');
  for (const v of ['DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD']) assert.ok(server.includes(v), v);
  assert.ok(!server.includes('node:sqlite'));
});

test('local fake uses PostgreSQL: deploy records engine postgres, data survives a second deploy, destroy removes the cluster', async () => {
  const dir = tmp();
  const env = envOf({ product: 'notes', cloud: 'local', environment: 'test' });
  const infra = await apply(dir, env);
  assert.ok(infra.resources.some((r) => r.kind === 'local:database' && r.name.endsWith('-postgresql')));
  try {
    const d = await deploy({ stateDir: dir, env, sha: SHA, buildDir: sample });
    assert.equal(d.status, 'deployed', d.reason);
    assert.equal(d.database?.engine, 'postgres');
    const added = await fetch(new URL('/api/notes', d.url!), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'kept in postgres' }) });
    assert.equal(added.status, 201);
    const again = await deploy({ stateDir: dir, env, sha: 'd'.repeat(40), buildDir: sample });
    assert.equal(again.status, 'deployed', again.reason);
    const list = await (await fetch(new URL('/api/notes', again.url!))).json() as { notes: Array<{ text: string }> };
    assert.ok(list.notes.some((n) => n.text === 'kept in postgres'));
  } finally {
    await destroy(dir, env);
  }
  assert.ok(!existsSync(join(dir, 'local', 'notes-test', 'pgdata')));
});

test('cicd --create on the local fake records the job; AWS and GCP refuse without --allow-real-cloud', async () => {
  const dir = tmp();
  const local = envOf({ product: 'notes', cloud: 'local', environment: 'test' });
  assert.equal((await cicdStatus(dir, local)).status, 'missing');
  assert.equal((await createCicdJob(dir, local)).status, 'created');
  assert.equal((await cicdStatus(dir, local)).status, 'exists');
  for (const cloud of ['aws', 'gcp'] as const) {
    const env = envOf({ product: 'notes', cloud, account: cloud === 'aws' ? '123456789012' : 'my-project-1', region: cloud === 'aws' ? 'us-east-1' : 'us-central1', environment: 'test', credentialRef: cloud === 'aws' ? 'aws-default' : 'gcp-default' });
    await assert.rejects(createCicdJob(dir, env), /--allow-real-cloud/);
  }
});

test('AWS CI/CD job: creates the role, least-privilege policy, CodeBuild project and webhook', async () => {
  const dir = tmp();
  const env = envOf({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const calls: string[] = [];
  const fake: Exec = async (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const a = args.join(' ');
    if (a.startsWith('sts get-caller-identity')) return { code: 0, stdout: '{"Account":"123456789012","Arn":"arn:aws:iam::123456789012:role/thanos"}', stderr: '', missing: false };
    if (a.startsWith('iam get-role')) return { code: 254, stdout: '', stderr: 'NoSuchEntity', missing: false };
    if (a.startsWith('codebuild batch-get-projects')) return { code: 0, stdout: '{"projects":[]}', stderr: '', missing: false };
    return { code: 0, stdout: '{}', stderr: '', missing: false };
  };
  const r = await createCicdJob(dir, env, { repo: 'example-org/notes', allowRealCloud: true }, fake);
  assert.equal(r.status, 'created', r.detail);
  assert.ok(calls.some((c) => c.includes('iam create-role --role-name bcl-notes-test-codebuild')));
  assert.ok(calls.some((c) => c.includes('iam put-role-policy')));
  assert.ok(calls.some((c) => c.includes('codebuild create-project')));
  assert.ok(calls.some((c) => c.includes('codebuild create-webhook')));
  const policy = JSON.stringify(codebuildPolicy(env));
  assert.ok(policy.includes('repository/bcl-notes-test'));
  assert.ok(!/"Action":\s*\[\s*"\*"/.test(policy));
});

test('deploy record is posted on the pull request: status and one comment updated in place; without credentials it says why', async () => {
  const statuses: unknown[] = []; const comments: Array<{ id: number; body: string }> = [];
  const srv = createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const send = (s: number, v: unknown) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    if (req.headers.authorization !== 'Bearer tok') return send(401, {});
    const p = new URL(req.url!, 'http://x').pathname;
    if (req.method === 'POST' && /\/statuses\//.test(p)) { statuses.push(JSON.parse(b)); return send(201, { url: 's' }); }
    if (p.endsWith('/issues/7/comments') && req.method === 'GET') return send(200, comments);
    if (p.endsWith('/issues/7/comments') && req.method === 'POST') { const c = { id: comments.length + 1, body: JSON.parse(b).body }; comments.push(c); return send(201, { html_url: 'c' + c.id }); }
    const m = p.match(/\/issues\/comments\/(\d+)$/);
    if (m && req.method === 'PATCH') { const c = comments.find((x) => x.id === Number(m[1]))!; c.body = JSON.parse(b).body; return send(200, { html_url: 'c' + c.id }); }
    send(404, {});
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as { port: number }).port;
  const d = { product: 'notes', environment: 'test', cloud: 'local' as const, url: 'http://127.0.0.1:4000/', sha: SHA, deployedBy: 'thanos' as const, via: 'local' as const, status: 'deployed' as const, deployedAt: new Date().toISOString(), database: { engine: 'postgres', reachable: true } };
  try {
    const none = await postDeployRecord('example-org/notes', 7, d, { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + port });
    assert.equal(none.posted, false);
    assert.match(none.detail, /credentials are not available/);
    const env = { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + port, THANOS_GITHUB_TOKEN: 'tok' };
    const first = await postDeployRecord('example-org/notes', 7, d, env);
    assert.equal(first.posted, true, first.detail);
    const second = await postDeployRecord('example-org/notes', 7, { ...d, status: 'failed', url: null, reason: 'health failed' }, env);
    assert.equal(second.posted, true, second.detail);
    assert.equal(comments.length, 1);
    assert.match(comments[0]!.body, /failed/);
    assert.deepEqual(statuses.map((s) => (s as { state: string }).state), ['success', 'failure']);
    assert.ok(!deployComment(d).includes('password'));
  } finally {
    srv.close();
  }
});
