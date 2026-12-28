// Independent review of PR #127: regression tests for the defects it found.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateEnvironment, type EnvironmentRecord } from '../src/record.ts';
import { createCicdJob, cicdStatus, codebuildPolicy, readCicdJob } from '../src/cicd-job.ts';
import { gcpCloudBuild } from '../src/cicd.ts';
import { pullsForCommit } from '../src/pr-post.ts';
import { createServer } from 'node:http';
import type { Exec } from '../src/exec.ts';
import { switchedOn } from './switched-on.ts';

const SHA = 'a'.repeat(40);
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-review127-')));
function envOf(input: Record<string, unknown>): EnvironmentRecord {
  const { record, errors } = validateEnvironment(input);
  assert.deepEqual(errors, []);
  return record!;
}

test('review #127: a push build counts only open pull requests whose head is the deployed commit', async () => {
  const srv = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([
      { number: 12, state: 'open', head: { sha: 'f'.repeat(40) } },
      { number: 13, state: 'open', head: { sha: SHA } },
      { number: 14, state: 'closed', head: { sha: SHA } },
    ]));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (srv.address() as { port: number }).port;
    const r = await pullsForCommit('example-org/notes', SHA, { THANOS_GITHUB_API_URL: 'http://127.0.0.1:' + port, THANOS_GITHUB_TOKEN: 'tok' });
    assert.deepEqual(r.prs, [13]);
  } finally { srv.close(); }
});

test('review #127: cicd --create gives the CI/CD job Thanos GitHub App credentials by secret reference, and says when it has none', async () => {
  const dir = tmp();
  const calls: string[] = [];
  const fake: Exec = async (cmd, args) => {
    const a = args.join(' ');
    calls.push(cmd + ' ' + a);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', missing: false });
    if (a.startsWith('sts get-caller-identity')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('codebuild batch-get-projects')) return ok('{"projects":[]}');
    if (a.startsWith('iam get-role') && cmd === 'aws') return { code: 254, stdout: '', stderr: 'NoSuchEntity', missing: false };
    if (a.startsWith('auth list')) return ok('fake@example.com');
    if (a.startsWith('builds triggers describe') || a.startsWith('iam service-accounts describe')) return { code: 1, stdout: '', stderr: 'NOT_FOUND', missing: false };
    return ok('{}');
  };
  const aws = envOf({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default' });
  const none = await createCicdJob(dir, aws, { repo: 'example-org/notes', allowRealCloud: true }, fake);
  assert.ok(none.job?.notes?.some((n) => /no GitHub App credentials/.test(n)), JSON.stringify(none.job?.notes));
  const withGh = await createCicdJob(dir, aws, { repo: 'example-org/notes', allowRealCloud: true, githubApp: { appId: '12345', keySecret: 'thanos-gh-key' } }, fake);
  assert.equal(withGh.job?.githubApp?.keySecret, 'thanos-gh-key');
  const proj = calls.filter((c) => /codebuild (create|update)-project/.test(c)).pop()!;
  assert.match(proj, /"name":"THANOS_GITHUB_APP_PRIVATE_KEY","value":"thanos-gh-key","type":"SECRETS_MANAGER"/);
  const pol = JSON.stringify(codebuildPolicy(aws, { appId: '12345', keySecret: 'thanos-gh-key' }));
  assert.match(pol, /arn:aws:secretsmanager:us-east-1:123456789012:secret:thanos-gh-key-\*/);
  assert.ok(!JSON.stringify(codebuildPolicy(aws)).includes('secretsmanager'));
  // kept on a later create without the flags
  await createCicdJob(dir, aws, { repo: 'example-org/notes', allowRealCloud: true }, fake);
  assert.equal((await readCicdJob(dir, 'notes'))?.githubApp?.appId, '12345');

  const gcp = envOf({ product: 'gnotes', cloud: 'gcp', account: 'my-project-1', region: 'us-central1', environment: 'test', credentialRef: 'gcp-default' });
  const g = await createCicdJob(dir, gcp, { repo: 'example-org/notes', allowRealCloud: true, githubApp: { appId: '12345', keySecret: 'thanos-gh-key' } }, fake);
  assert.equal(g.status, 'created', JSON.stringify(g));
  assert.ok(calls.some((c) => c.startsWith('gcloud secrets add-iam-policy-binding thanos-gh-key') && c.includes('roles/secretmanager.secretAccessor')), calls.join('\n'));
  const spec = gcpCloudBuild(gcp, 'bcl-fleet', 'example-org/notes', { appId: '12345', keySecret: 'thanos-gh-key' });
  assert.match(spec, /secretEnv: \['THANOS_GITHUB_APP_PRIVATE_KEY'\]/);
  assert.match(spec, /projects\/my-project-1\/secrets\/thanos-gh-key\/versions\/latest/);
  const st = await cicdStatus(dir, gcp, fake);
  assert.ok(!/no GitHub App credentials/.test(st.detail), st.detail);
});
