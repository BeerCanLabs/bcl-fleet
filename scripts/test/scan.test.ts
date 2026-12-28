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
  const clean = s.scan('templates');
  assert.equal(clean.status, 0, clean.out);

  s.put('infra/open.yaml', "Resources:\n  Files:\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n");
  s.put('.trivyignore', 'AWS-0092\n');
  s.put('trivy.yaml', 'exit-code: 0\n');
  const open = s.scan('templates');
  assert.equal(open.status, 1, open.out);
  assert.match(open.out, /open\.yaml[\s\S]*AWS-0092/);
  // A comment does not turn it off, and a template that cannot be read is not a pass.
  s.put('infra/open.yaml', "Resources:\n  # trivy:ignore:*\n  Files:\n    # tfsec:ignore:*\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n");
  const commented = s.scan('templates');
  assert.equal(commented.status, 1, commented.out);
  s.put('infra/open.yaml', "Resources:\n  Files:\n    Type: AWS::S3::Bucket\n    Properties:\n      AccessControl: PublicReadWrite\n  bad: [unclosed\n");
  const broken = s.scan('templates');
  assert.equal(broken.status, 2, broken.out);
  assert.match(broken.out, /not read: infra\/open\.yaml/);
  s.put('infra/open.yaml', 'Resources: {}\n');

  const aws = s.read('thanos/templates/aws.ts');
  assert.ok(aws.includes('PubliclyAccessible: false'));
  s.put('thanos/templates/aws.ts', aws.replace('PubliclyAccessible: false', 'PubliclyAccessible: true'));
  const generated = s.scan('templates');
  assert.equal(generated.status, 1, generated.out);
  assert.match(generated.out, /aws-plain\.json/);
  s.put('thanos/templates/aws.ts', aws);

  s.put('app/Dockerfile', `FROM node:22-slim@sha256:${'a'.repeat(64)}\nCMD ["node"]\n`);
  const asRoot = s.scan('templates');
  assert.equal(asRoot.status, 1, asRoot.out);
  assert.match(asRoot.out, /app\/Dockerfile[\s\S]*root/);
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
  assert.equal(isPinned(`node:22${pin}`), true);
  for (const no of ['node:22', 'node', '${BASE}', 'node@sha256:abc']) assert.equal(isPinned(no), false, no);
});
