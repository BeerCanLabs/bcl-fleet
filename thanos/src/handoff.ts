// Take over a finished build from the build job (docs/thanos-environments.md section 4a, "The trust boundary").
// The build ran code that may not be reviewed, so nothing it wrote is believed. What it built is read from
// CodeBuild's own record of the build: which project, repository, pull request and commit, and the checksum of its
// output. The image is pushed as data and never run here.

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILD_IMAGE_FILE, UNTRUSTED_PREFIX } from './cicd.ts';
import { cicdNames } from './cicd-job.ts';
import { repoFromUrl } from './ci-context.ts';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { run, type Exec } from './exec.ts';
import type { EnvironmentRecord } from './record.ts';

export interface VerifiedBuild {
  sha: string;
  /** Set when the build is for a pull request; not set for a push to the configured branch. */
  pr?: number;
  /** s3:// address and checksum of the build output, from CodeBuild. */
  artifact: string;
  artifactSha256: string;
}

export interface BuildExpectation { project: string; repo?: string; branch: string }

interface CodeBuildBuild {
  arn?: string; projectName?: string; buildStatus?: string; sourceVersion?: string; resolvedSourceVersion?: string;
  source?: { type?: string; location?: string };
  artifacts?: { location?: string; sha256sum?: string };
}

/** A build this deploy job does not deploy. `failed`: the build itself did not succeed. */
export class BuildRefused extends Error {
  readonly sha?: string;
  readonly pr?: number;
  readonly failed: boolean;
  constructor(why: string, at: { sha?: string; pr?: number }, failed: boolean) {
    super('this build is not deployed: ' + why);
    this.sha = at.sha; this.pr = at.pr; this.failed = failed;
  }
}

/** Check CodeBuild's record of a build against what this deploy job accepts. Throws with the reason it is refused. */
export function verifyBuild(env: EnvironmentRecord, build: CodeBuildBuild, want: BuildExpectation): VerifiedBuild {
  const sha = build.resolvedSourceVersion ?? '';
  // Pull request builds have pr/<n>; push builds have the branch or the commit. Either may end in ^{<commit>}.
  const version = (build.sourceVersion ?? '').replace(/\^\{[0-9a-f]{40}\}$/, '');
  const pr = /^pr\/([1-9][0-9]{0,8})$/.exec(version);
  const known = { ...(/^[0-9a-f]{40}$/.test(sha) ? { sha } : {}), ...(pr ? { pr: Number(pr[1]) } : {}) };
  const refuse = (why: string, failed = false): never => { throw new BuildRefused(why, known, failed); };
  if (build.projectName !== want.project) refuse('it is a build of project ' + String(build.projectName) + ', not ' + want.project);
  if (build.buildStatus !== 'SUCCEEDED') refuse('its status is ' + String(build.buildStatus), true);
  if (want.repo && repoFromUrl(build.source?.location)?.toLowerCase() !== want.repo.toLowerCase()) refuse('its source is not the repository ' + want.repo);
  if (!/^[0-9a-f]{40}$/.test(sha)) refuse('CodeBuild does not say which commit it built');
  if (!pr && ![sha, want.branch, 'refs/heads/' + want.branch].includes(version)) refuse('it was started for ' + (version || 'an unknown version') + ', which is neither a pull request nor the branch ' + want.branch);
  const at = `arn:aws:s3:::${cicdNames(env).stateBucket}/${UNTRUSTED_PREFIX}/`;
  const location = build.artifacts?.location ?? '';
  if (!location.startsWith(at) || location.includes('..')) refuse('its output is not in the build area of the state bucket');
  const artifactSha256 = build.artifacts?.sha256sum ?? '';
  if (!/^[0-9a-f]{64}$/.test(artifactSha256)) refuse('CodeBuild has no checksum for its output');
  return { sha, ...(pr ? { pr: Number(pr[1]) } : {}), artifact: 's3://' + location.slice('arn:aws:s3:::'.length), artifactSha256 };
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}

const BUILD_ID = /^(arn:aws:codebuild:[a-z0-9-]+:[0-9]{12}:build\/)?([A-Za-z0-9_-]{2,255}):[0-9a-f-]{36}$/;

export async function readBuild(env: EnvironmentRecord, buildId: string, want: BuildExpectation, exec: Exec = run): Promise<VerifiedBuild> {
  if (!BUILD_ID.test(buildId)) throw new Error('--build-id must be a CodeBuild build id or its ARN');
  const c = await resolveCredentialAsync('aws', env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const r = await exec('aws', ['codebuild', 'batch-get-builds', '--ids', buildId, '--region', env.region, '--output', 'json', ...c.args], { env: credentialChildEnv(c) });
  let build: CodeBuildBuild | undefined;
  try { build = (JSON.parse(r.stdout) as { builds?: CodeBuildBuild[] }).builds?.[0]; } catch { /* reported below */ }
  if (r.code !== 0 || !build) throw new Error('CodeBuild has no record of build ' + buildId);
  return verifyBuild(env, build, want);
}

/** Copy the verified build's image into the product's image store. Returns the image by digest, or undefined when the version has no Dockerfile. */
export async function pushVerifiedImage(env: EnvironmentRecord, b: VerifiedBuild, exec: Exec = run): Promise<string | undefined> {
  const c = await resolveCredentialAsync('aws', env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const childEnv = credentialChildEnv(c);
  const dir = await mkdtemp(join(tmpdir(), 'thanos-build-'));
  try {
    const zip = join(dir, 'build.zip');
    const get = await exec('aws', ['s3', 'cp', b.artifact, zip, '--no-progress', '--region', env.region, ...c.args], { env: childEnv, timeoutMs: 900_000 });
    if (get.code !== 0) throw new Error('the build output could not be read from the state bucket');
    // Another build could have written to the same place; the checksum is CodeBuild's, for this build.
    if (await sha256File(zip) !== b.artifactSha256) throw new Error('this build is not deployed: its output does not match the checksum CodeBuild recorded for it');
    const un = await exec('unzip', ['-q', '-o', '-j', zip, BUILD_IMAGE_FILE, '-d', dir], { env: { PATH: process.env.PATH }, timeoutMs: 600_000 });
    const tar = join(dir, BUILD_IMAGE_FILE);
    const file = await lstat(tar).catch(() => undefined);
    if (un.code !== 0 || !file?.isFile()) throw new Error('this build is not deployed: its output holds no image file');
    if (file.size === 0) return undefined; // awsImageBuildspec
    const repo = `${env.account}.dkr.ecr.${env.region}.amazonaws.com/${cicdNames(env).prefix}`;
    const push = await exec('crane', ['push', tar, repo + ':' + b.sha], { env: childEnv, timeoutMs: 900_000 });
    const digest = /@(sha256:[0-9a-f]{64})\s*$/.exec(push.stdout.trim())?.[1];
    if (push.code !== 0 || !digest) throw new Error('the image could not be pushed to the image store: ' + (push.stderr.trim().split('\n').pop() ?? ''));
    return repo + '@' + digest;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
