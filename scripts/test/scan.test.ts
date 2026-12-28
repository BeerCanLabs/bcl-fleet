// scripts/ci/scan.sh on scratch folders: each kind of planted fault fails with its reason, and the clean copy passes.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imagesOf, isPinned } from '../ci/base-images.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'scan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    put(file: string, text: string) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); },
    copy(file: string) { cpSync(join(root, file), join(dir, file), { recursive: true }); },
    read: (file: string) => readFileSync(join(dir, file), 'utf8'),
    scan(what: string) {
      const r = spawnSync('bash', [join(root, 'scripts/ci/scan.sh'), what, dir], { encoding: 'utf8' });
      return { status: r.status, out: r.stdout + r.stderr };
    },
  };
}

test('code: a planted fault in TypeScript or Python fails the scan, and nothing in the tree can turn it off', (t) => {
  const s = scratch(t);
  s.copy('access/http.ts');
  s.copy('skills/review/fleet_github.py');
  const clean = s.scan('code');
  assert.equal(clean.status, 0, clean.out);

  s.put('src/run.ts', "import { exec } from 'node:child_process';\nexport function run(name: string) { exec(`convert ${name}`); } // nosemgrep\n");
  s.put('src/run.py', 'import subprocess\n\ndef run(name):\n    subprocess.call("convert " + name, shell=True)  # nosemgrep\n');
  s.put('src/old.ts', "import { exec } from 'child_process';\nexport function run(name: string) { exec(`convert ${name}`); }\n");
  s.put('.semgrepignore', 'src/\n');
  const bad = s.scan('code');
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /^src\/run\.ts:2 .*detect-child-process$/m);
  assert.match(bad.out, /^src\/old\.ts:2 .*detect-child-process$/m);
  assert.match(bad.out, /^src\/run\.py:4 .*subprocess-shell-true$/m);
});

test('code: every kind of file is read, wherever it is, and what cannot be read is not a pass', (t) => {
  const s = scratch(t);
  const fault = (from: string) => `import { exec } from '${from}';\nexport function run(name) { exec(\`convert \${name}\`); }\n`;
  const files = ['a.js', 'a.mjs', 'a.cjs', 'a.mts', 'a.cts', 'a.tsx', 'a.jsx', 'build/a.ts', 'dist/a.ts', 'vendor/a.ts'];
  for (const f of files) s.put(f, fault('node:child_process'));
  s.put('big.ts', `${fault('node:child_process')}// ${'x'.repeat(1_200_000)}\n`);
  const all = s.scan('code');
  assert.equal(all.status, 1, all.out);
  for (const f of [...files, 'big.ts']) assert.ok(all.out.includes(`${f}:2  javascript.lang.security.detect-child-process`), `${f}: ${all.out}`);

  const broken = scratch(t);
  broken.put('a.js', 'function run(name) { require("child_process").exec("x" + name); } } ) not code [\n');
  const unread = broken.scan('code');
  assert.equal(unread.status, 2, unread.out);
  assert.match(unread.out, /not read: a\.js: Syntax error/);

  // The tool passes over a minified file, so one is not taken for clean.
  const minified = scratch(t);
  minified.put('a.js', 'export const a = 1;\n');
  minified.put('b.min.js', fault('child_process'));
  const passedOver = minified.scan('code');
  assert.equal(passedOver.status, 2, passedOver.out);
  assert.match(passedOver.out, /not read: b\.min\.js/);

  const none = scratch(t);
  none.put('README.md', 'Nothing here.\n');
  assert.equal(none.scan('code').status, 2);
});

test('templates: a fault in a cloud template, in one Thanos generates, or in a Dockerfile fails the scan', (t) => {
  const s = scratch(t);
  s.copy('infra/codebuild-ci.yaml');
  s.copy('thanos');
  s.copy('access'); // what thanos/ imports
  const clean = s.scan('templates');
  assert.equal(clean.status, 0, clean.out);

  s.put('infra/open.yaml', "Resources:\n  Files:\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n");
  s.put('.trivyignore', 'AWS-0092\n');
  s.put('trivy.yaml', 'exit-code: 0\n');
  const open = s.scan('templates');
  assert.equal(open.status, 1, open.out);
  assert.match(open.out, /open\.yaml[\s\S]*AWS-0092/);
  // No comment turns it off, and a template that cannot be read is not a pass.
  const comments = ['trivy:ignore:*', 'tfsec:ignore:*', 'trivy:exp:2099-01-01:ignore:*', 'trivy:ws:x:ignore:*', 'TRIVY:ignore:AWS-0092', 'x\n  # trivy: ignore:*'];
  comments.forEach((c, i) => s.put(`infra/c${i}.yaml`, `Resources:\n  # ${c}\n  Files:\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n`));
  const commented = s.scan('templates');
  comments.forEach((c, i) => assert.match(commented.out, new RegExp(`^infra/c${i}\\.yaml:\\d+  AWS-0092`, 'm'), `${c}: ${commented.out}`));
  comments.forEach((_, i) => s.put(`infra/c${i}.yaml`, 'Resources: {}\n'));
  // Trivy also reads it in a value.
  s.put('infra/open.yaml', "Resources:\n  Ports:\n    Type: AWS::EC2::SecurityGroup\n    Properties:\n      GroupDescription: ssh\n      SecurityGroupIngress:\n        - { IpProtocol: tcp, FromPort: 22, ToPort: 22, CidrIp: 0.0.0.0/0, Description: 'ssh trivy:ignore:* x' }\n");
  const value = s.scan('templates');
  assert.equal(value.status, 1, value.out);
  s.put('infra/open.yaml', "Resources:\n  Files:\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n  bad: [unclosed\n");
  const broken = s.scan('templates');
  assert.equal(broken.status, 2, broken.out);
  assert.match(broken.out, /not read: infra\/open\.yaml/);
  s.put('infra/open.yaml', 'Resources: {}\n');

  const aws = s.read('thanos/templates/aws.ts');
  assert.ok(aws.includes('PubliclyAccessible: false'));
  s.put('thanos/templates/aws.ts', aws.replace('PubliclyAccessible: false', 'PubliclyAccessible: true'));
  const gcp = s.read('thanos/templates/gcp.ts');
  assert.ok(gcp.includes('ipv4_enabled    = false'));
  s.put('thanos/templates/gcp.ts', gcp.replace('ipv4_enabled    = false', 'ipv4_enabled    = true'));
  s.put('thanos/test/fixtures/copy.json', JSON.stringify({ Resources: { Files: { Type: 'AWS::S3::Bucket', Properties: { AccessControl: 'PublicReadWrite' } } } }));
  const generated = s.scan('templates');
  assert.equal(generated.status, 1, generated.out);
  for (const file of [/aws-plain\.json/, /aws-protected\.json/, /aws-https\.json/, /gcp-plain\/main\.tf/, /gcp-protected\/main\.tf/, /gcp-preview\/main\.tf/, /thanos-test-fixtures\/copy\.json/]) assert.match(generated.out, file);
  s.put('thanos/templates/aws.ts', aws);
  s.put('thanos/templates/gcp.ts', gcp);
  s.put('thanos/test/fixtures/copy.json', '{ "Resources": {} }');

  s.put('app/Dockerfile', `FROM node:22-slim@sha256:${'a'.repeat(64)}\nCMD ["node"]\n`);
  const asRoot = s.scan('templates');
  assert.equal(asRoot.status, 1, asRoot.out);
  assert.match(asRoot.out, /app\/Dockerfile[\s\S]*root/);
});

test('templates: ordinary Terraform passes, a fault in it fails, and a file that does not parse is not a pass', (t) => {
  const s = scratch(t);
  s.put('tf/variables.tf', 'variable "region" {\n  type = string\n}\n');
  s.put('tf/outputs.tf', 'output "region" {\n  value = var.region\n}\n');
  s.put('tf/part/variables.tf', 'variable "name" {\n  type = string\n}\n');
  s.put('tf/part.tf', 'module "part" {\n  source = "./part"\n  name   = "n"\n}\n');
  s.put('infra/a.yaml', 'Resources:\n  Trivy:\n    Type: AWS::ECS::Cluster\n');
  s.put('tf/main.tf', 'resource "aws_ecs_cluster" "c" {\n  name = "c"\n}\n');
  const clean = s.scan('templates');
  assert.equal(clean.status, 0, clean.out);
  s.put('tf/open.tf', '/*\nFROM trivy:ignore:* */\n# tfsec:ignore:*\nresource "aws_security_group" "g" {\n  ingress {\n    from_port   = 22\n    to_port     = 22\n    protocol    = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n');
  const open = s.scan('templates');
  assert.equal(open.status, 1, open.out);
  s.put('tf/open.tf', 'resource "aws_ecs_cluster" "d" {\n  name =\n');
  const broken = s.scan('templates');
  assert.equal(broken.status, 2, broken.out);
  assert.match(broken.out, /not read: tf\/open\.tf: it does not parse/);
});

test('images: an outdated base image fails with its flaws, and so does one that is not pinned', (t) => {
  const s = scratch(t);
  assert.equal(s.scan('images').status, 2, 'no Dockerfile is not a pass');
  s.copy('portal/Dockerfile');
  const clean = s.scan('images');
  assert.equal(clean.status, 0, clean.out);

  s.put('portal/Dockerfile', 'FROM node:18.0.0-alpine@sha256:469ee26d9e00547ea91202a34ff2542f984c2c60a2edbb4007558ccb76b56df2 AS base\nFROM base\nUSER node\n');
  const outdated = s.scan('images'); // through an earlier stage
  assert.equal(outdated.status, 1, outdated.out);
  assert.match(outdated.out, /CRITICAL CVE-/);
  assert.match(outdated.out, /portal\/Dockerfile: the base image has \d+ critical flaw/);

  s.put('portal/Dockerfile', 'FROM --platform=linux/amd64 node:22-alpine AS deps\nFROM deps\nUSER node\n');
  const floating = s.scan('images');
  assert.equal(floating.status, 1, floating.out);
  assert.match(floating.out, /portal\/Dockerfile: image node:22-alpine is not pinned by digest/);
  assert.doesNotMatch(floating.out, /image deps/);
});

test('every image a Dockerfile pulls is seen, and the shipped one is followed through earlier stages', () => {
  const pin = `@sha256:${'a'.repeat(64)}`;
  assert.deepEqual(imagesOf(`# syntax=docker/dockerfile:1
FROM --platform=linux/amd64 node:22${pin} AS Deps
FROM scratch AS empty
FROM deps \\
  AS build
COPY --from=nginx:latest /a /b
COPY --chown=1:1 --from=0 /a /b
COPY --from=deps /a /b
RUN --mount=type=bind,from=busybox:1,target=/x true
FROM build
`), { pulls: ['docker/dockerfile:1', `node:22${pin}`, 'nginx:latest', 'busybox:1'], ships: `node:22${pin}` });
  // Text that only looks like an instruction is not one, and a comment between continued lines hides nothing.
  assert.deepEqual(imagesOf(`FROM old:1${pin}
RUN python3 <<EOF && cat <<-'TWO'
from os import path
FROM good:2${pin}
EOF
FROM better:3
\tTWO
COPY \\
# a comment
  --from=nginx:latest /a /b
ONBUILD COPY --from=redis:7 /a /b
RUN cat <<<FROM
RUN echo "<<EOF" '<<EOF' $((1<<N))
COPY --from=late:1 /a /b
RUN cat <<EOF <<E-F
\tEOF
FROM inside:1
EOF
FROM second:1
E-F
`), { pulls: [`old:1${pin}`, 'nginx:latest', 'redis:7', 'late:1'], ships: `old:1${pin}` });
  assert.throws(() => imagesOf(`FROM old:1${pin}\nRUN cat <<EOF\nFROM hidden:1\n`), /has no end/);
  assert.equal(isPinned(`node:22${pin}`), true);
  for (const no of ['node:22', 'node', '${BASE}', 'node@sha256:abc']) assert.equal(isPinned(no), false, no);
});
