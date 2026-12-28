// The CI template, the portal image and the secret scan keep their safety properties (SECURITY.md, docs/CODEBUILD_CI.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGES } from '../../thanos/src/cicd.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const { parse } = createRequire(join(root, 'portal', 'package.json'))('yaml') as { parse: (s: string, o?: object) => any };
const template = parse(read('infra/codebuild-ci.yaml'), { logLevel: 'error' });
const project = template.Resources.Project.Properties;
const buildspec = parse(project.Source.BuildSpec);
const commands: string[] = [...buildspec.phases.pre_build.commands, ...buildspec.phases.build.commands];

test('fork pull requests from people without write access wait for a comment approval', () => {
  const policy = project.Triggers.PullRequestBuildPolicy;
  assert.ok(['FORK_PULL_REQUESTS', 'ALL_PULL_REQUESTS'].includes(policy.RequiresCommentApproval), policy.RequiresCommentApproval);
  assert.deepEqual([...policy.ApproverRoles].sort(), ['GITHUB_ADMIN', 'GITHUB_MAINTAIN', 'GITHUB_WRITE']);
});

test('the CI role holds its own log actions and the two connection actions, and no others', () => {
  const statements = template.Resources.ServiceRole.Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const actions = statements.flatMap((s: any) => [s.Action].flat()).map((a: any) => (typeof a === 'string' ? a : a[0]));
  assert.deepEqual(actions.sort(), ['${Prefix}:GetConnection', '${Prefix}:GetConnectionToken', 'logs:CreateLogStream', 'logs:PutLogEvents']);
  assert.equal(template.Resources.ServiceRole.Properties.ManagedPolicyArns, undefined);
});

test('the commit status is still named test', () => {
  assert.equal(template.Parameters.StatusContext.Default, 'test');
});

test('the build scans, audits, installs from lockfiles, and repeats no command', () => {
  assert.ok(commands.some((c) => c.includes('scripts/ci/secret-scan.sh')));
  assert.ok(commands.some((c) => c.includes('scripts/ci/audit.sh')));
  assert.match(read('scripts/ci/audit.sh'), /^bash scripts\/ci\/scan\.sh all .*\n(.*\n)*wait "\$scan" \|\| status=1$/m, 'the audit step runs the scans and fails with them');
  assert.deepEqual(commands.filter((c) => /npm (install|i)\b/.test(c)), []);
  assert.equal(new Set(commands).size, commands.length, 'a command appears twice');
});

test('the build runs every suite through the one script, with a dependency and browser cache', () => {
  assert.ok(commands.some((c) => c.includes('scripts/ci/test.mjs')));
  assert.deepEqual(commands.filter((c) => /npm (run )?test\b|node --test/.test(c)), []);
  assert.equal(project.Cache.Type, 'LOCAL');
  assert.ok(buildspec.cache.paths.length > 0);
});

test('a test file that no suite runs fails the run', () => {
  const dir = join(root, 'addons', `orphan-check-${process.pid}`);
  mkdirSync(dir);
  try {
    writeFileSync(join(dir, 'x.test.ts'), '');
    const r = spawnSync(process.execPath, [join(root, 'scripts/ci/test.mjs'), '--list'], { encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /x\.test\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every base image is pinned to an exact version', () => {
  const files = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).stdout.split('\n');
  const all = files.length > 1 ? files : readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => !f.includes('node_modules'));
  const dockerfiles = all.filter((f) => /(^|\/)Dockerfile$/.test(f));
  assert.ok(dockerfiles.includes('portal/Dockerfile') && dockerfiles.includes('thanos/sample-product/Dockerfile'), dockerfiles.join());
  for (const file of dockerfiles) {
    const text = read(file);
    const from = text.split('\n').filter((l) => /^FROM /i.test(l));
    assert.ok(from.length > 0, file);
    for (const line of from) assert.match(line, /^FROM \S+@sha256:[0-9a-f]{64}( AS \S+)?$/, file);
    assert.doesNotMatch(text, /^# *syntax=/m, `${file}: a syntax line pulls one more image`);
  }
  for (const image of Object.values(IMAGES)) assert.match(image, /@sha256:[0-9a-f]{64}$/);
});

test('the CI image must be given at an exact version', () => {
  assert.deepEqual(project.Environment.Image, 'BuildImage'); // !Ref
  const p = template.Parameters.BuildImage;
  assert.equal(p.Default, undefined);
  const allowed = new RegExp(p.AllowedPattern);
  for (const ok of ['aws/codebuild/standard:7.0-1.0.0', 'aws/codebuild/standard:7.0-26.03.25', `registry.example/ci@sha256:${'a'.repeat(64)}`]) assert.match(ok, allowed);
  for (const no of ['aws/codebuild/standard:7.0', 'aws/codebuild/standard:latest', 'aws/codebuild/standard:7.0-', 'registry.example/ci:1.2.3', 'registry.example/ci@sha256:abc']) assert.doesNotMatch(no, allowed);
});

test('the portal image holds no npm, which its scan leaves out', () => {
  const last = read('portal/Dockerfile').split(/^FROM /m).at(-1)!;
  assert.match(last, /^RUN rm -rf \/usr\/local\/lib\/node_modules /m);
});

test('the secret scan passes a clean repository and fails on a value in the history or the working tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'secret-scan-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=ci', '-c', 'user.email=ci@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  const scan = () => spawnSync('bash', [join(root, 'scripts/ci/secret-scan.sh'), dir], { encoding: 'utf8' });
  // Made at run time, so no secret-shaped text is committed here.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const value = 'ghp' + '_' + [...randomBytes(36)].map((b) => alphabet[b % alphabet.length]).join('');
  try {
    git('init', '-q');
    writeFileSync(join(dir, 'a.txt'), 'nothing here\n');
    git('add', '.');
    git('commit', '-qm', 'one');
    const clean = scan();
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);

    writeFileSync(join(dir, 'untracked.env'), `TOKEN=${value}\n`);
    const tree = scan();
    assert.equal(tree.status, 1, tree.stdout + tree.stderr);
    assert.ok(!(tree.stdout + tree.stderr).includes(value), 'the value is redacted');

    git('add', '.');
    git('commit', '-qm', 'two');
    git('rm', '-q', 'untracked.env');
    git('commit', '-qm', 'three');
    assert.equal(scan().status, 1, 'a value removed by a later commit is still found');

    writeFileSync(join(dir, '.gitleaks.toml'), '[allowlist]\npaths = [".*"]\n');
    assert.equal(scan().status, 1, 'a config file in the scanned tree does not switch the scan off');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the portal image is built from an allow list', () => {
  const rules = read('portal/Dockerfile.dockerignore').split('\n').filter((l) => l && !l.startsWith('#'));
  assert.equal(rules[0], '*');
});
