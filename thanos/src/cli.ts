// Thanos command line (docs/thanos-environments.md).
//   node thanos/cli.ts env set --product <id> --cloud aws|gcp|local [--account <id>] [--region <r>] --environment <name> --credential-ref <ref> [--allow-from <address or range>,...] [--project-number <number>] [--protect-data|--no-protect-data] [--domain <name> --hosted-zone <id>] [--state-dir <dir>]
//   node thanos/cli.ts env show --product <id>
//   node thanos/cli.ts check --product <id>
//   node thanos/cli.ts plan --product <id>
//   node thanos/cli.ts apply --product <id> [--allow-delete] [--allow-real-cloud]      (--allow-delete: turns data protection off before destroy; only when a person asked for the environment to be removed)
//   node thanos/cli.ts destroy --product <id> [--allow-real-cloud]
//   node thanos/cli.ts switch show|push --product <id>      (may Thanos create and deploy? push copies the answer to the CI/CD job; only the portal changes it)
//   node thanos/cli.ts deploy --product <id> --sha <40 hex> [--build-dir <dir> | --image <image>] [--pr <n>] [--allow-real-cloud]
//   node thanos/cli.ts deploy-build --product <id> --build-id <id> --build-project <name> [--repo <owner/repo>] [--branch <name>] --allow-real-cloud
//     (the AWS deploy job runs this: it checks a finished image build with CodeBuild, then deploys it)
//     deploy and deploy-build wait for their turn in the test environment with --take-turn [--wait-minutes <n>] [--turn-minutes <n>];
//     without it, deploy refuses to replace a version under test unless --ignore-turn is given
//   node thanos/cli.ts turn show --product <id>
//   node thanos/cli.ts turn release --product <id> --pr <n> --sha <40 hex>      (QA has finished with this version)
//   node thanos/cli.ts preview config --product <id> [--enable | --disable] [--max <n>] [--max-age-hours <n>]      (off by default)
//   node thanos/cli.ts preview up --product <id> --pr <n> --sha <40 hex> [--build-dir <dir> | --image <image>] [--wait-minutes <n>] [--repo <owner/repo>] [--allow-real-cloud]
//   node thanos/cli.ts preview sync --product <id> --repo <owner/repo> [--allow-real-cloud]      (a preview for each open pull request with a finished build; closed and aged ones are removed)
//   node thanos/cli.ts preview list|down|sweep --product <id> [--pr <n>] [--repo <owner/repo>] [--allow-real-cloud]
//   node thanos/cli.ts deployment --product <id> [--refresh]      (--refresh first reads the record a CI/CD job wrote)
//   node thanos/cli.ts cicd --product <id> [--out <dir>] [--create [--repo <owner/repo>] [--branch <name>] [--allow-real-cloud] | --status] [on create: --github-app-id <id> --github-key-secret <secret> [--github-installation-id <id>]]
//   in a CI/CD job deploy also takes --job-identity (use the job's own cloud identity) and --publish (write the record to the state bucket)
//   deploy also takes [--repo <owner/repo>] to post the deploy record on the pull request (--pr <n>) with Thanos's GitHub App
//   node thanos/cli.ts readiness [--product <id>]
// Prints names and references only, never secret values.

import { rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { awsBuildspec, awsImageBuildspec, gcpCloudBuild, gcpPullBuild } from './cicd.ts';
import { deploy, type DeployInput } from './deploy.ts';
import { apply, checkCredential, destroy, loadEnvironment, plan } from './provision.ts';
import { readiness } from './readiness.ts';
import { cicdStatus, createCicdJob, readCicdJob } from './cicd-job.ts';
import { postDeployRecord, pullMovedOn, pullsForCommit, type PostResult as PostOutcome, testedSince } from './pr-post.ts';
import { ciContext } from './ci-context.ts';
import { BuildRefused, pushVerifiedImage, readBuild } from './handoff.ts';
import { fetchDeployment, publishDeployment } from './publish.ts';
import { assertNoOtherTurn, deployInTurn, turnStore } from './deploy-in-turn.ts';
import { assertNoPreviews, listPreviews, NoImage, previewDown, previewSettings, previewSweep, previewSync, previewUp, pullClosed, setPreviewSettings } from './previews.ts';
import { onFactory } from '../../access/factory-addon.ts';
import { openPortalState } from './portal-state.ts';
import { assertMayCreate, pushSwitch, switchProblem, ThanosOff } from './switch.ts';
import { wakeRefProblem, wakeThanos, type DeployFailure } from './wake.ts';
import { DEFAULT_TEST_MINUTES, DEFAULT_WAIT_MINUTES, isActive, releaseTurn, type Turn } from './turns.ts';
import { defaultStateDir, inboundProblem, readDeployment, readEnvironment, readInfra, keepChoices, validateEnvironment, writeEnvironment, type DeploymentRecord, type EnvironmentRecord } from './record.ts';

const argv = process.argv.slice(2);
const flags = new Map<string, string | true>();
const positional: string[] = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a.startsWith('--')) {
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags.set(a.slice(2), next); i++; } else flags.set(a.slice(2), true);
  } else positional.push(a);
}
const flag = (n: string) => { const v = flags.get(n); return typeof v === 'string' ? v : undefined; };
/** On a factory: a working copy of what the portal holds, opened in main. Anywhere else: the state directory. */
let stateDir = resolve(flag('state-dir') ?? defaultStateDir());
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

function need(n: string): string {
  const v = flag(n);
  if (!v) { console.error(`missing --${n}`); process.exit(2); }
  return v;
}

/** Inside a CI/CD job the job's own cloud identity is used; the reference in the record is for where Thanos runs. */
function asJob(env: EnvironmentRecord): EnvironmentRecord {
  return env.cloud === 'local' ? env : { ...env, credentialRef: env.cloud === 'aws' ? 'aws-default' : 'gcp-default' };
}

/** In a CI/CD job a failed deploy starts Thanos, once (docs section 4d). Anywhere else someone is already looking. */
let askedForThanos = false;
/** What a deploy command is deploying, as far as it is known yet. */
let deploying: { env: EnvironmentRecord; sha?: string; pr?: number } | undefined;
const viaOf = (env: EnvironmentRecord): DeploymentRecord['via'] => (env.cloud === 'aws' ? 'codebuild' : env.cloud === 'gcp' ? 'cloud-build' : 'local');
async function startThanos(f: DeployFailure) {
  if (askedForThanos || !ciContext().ci) return undefined;
  askedForThanos = true;
  return wakeThanos(f);
}

/** Post the deploy record on the pull request when it is known, and print the result (docs section 4b). */
async function report(r: DeploymentRecord): Promise<number> {
  const ci = ciContext();
  const repo = flag('repo') ?? ci.repo;
  let pr = flag('pr') ? Number(flag('pr')) : r.pr ?? ci.pr;
  let posted: PostOutcome | undefined;
  const tryPost = async (rp: string, n: number | undefined) => {
    try {
      return await postDeployRecord(rp, n, n && !r.pr ? { ...r, pr: n } : r);
    } catch (e) {
      // The deploy is already recorded; a GitHub failure is reported, not thrown (docs/thanos-environments.md section 4b).
      return { posted: false, detail: 'not posted on the pull request: GitHub could not be reached (' + ((e as Error).message || 'unknown error') + ')' };
    }
  };
  if (repo && !pr && ci.ci && !flag('pr')) {
    // A push build: find the open pull request whose head is the deployed commit.
    try {
      const found = await pullsForCommit(repo, r.sha);
      if (found.prs?.length === 1) pr = found.prs[0];
      else if (found.prs) posted = { ...(await tryPost(repo, undefined)), detail: '' };
      else posted = { posted: false, detail: 'not posted on a pull request: the pull request is not known (' + found.detail + ')' };
      if (found.prs && found.prs.length !== 1 && posted) {
        const st = posted;
        posted = { ...st, detail: 'no comment on a pull request: ' + (found.prs.length === 0 ? 'no open pull request has' : found.prs.length + ' open pull requests (' + found.prs.map((n) => '#' + n).join(', ') + ') have') + ' commit ' + r.sha.slice(0, 12) + ' as its head; ' + (st.posted ? 'the commit status was posted on the commit' : st.detail) };
      }
    } catch (e) {
      posted = { posted: false, detail: 'not posted on a pull request: GitHub could not be reached (' + ((e as Error).message || 'unknown error') + ')' };
    }
  }
  if (!posted) {
    if (repo) posted = await tryPost(repo, pr);
    else if (flag('pr')) posted = { posted: false, detail: 'not posted on pull request #' + flag('pr') + ': --repo <owner/repo> was not given' };
    else if (ci.ci) posted = { posted: false, detail: 'not posted on a pull request: the CI/CD job did not say which repository' + (pr ? ' pull request #' + pr + ' is in' : ' or pull request this build is for') };
  }
  const wake = r.status === 'failed' ? await startThanos({ ...r, ...(pr ? { pr } : {}), repo }) : undefined;
  out({ ...r, ...(posted && pr ? { pr } : {}), ...(posted ? { pullRequest: posted } : {}), ...(wake ? { thanos: wake } : {}) });
  return r.status === 'deployed' ? 0 : 1;
}

/** The version has no Dockerfile. Before the first story that is as it should be; once a merge was deployed, it is a failed deploy. */
async function nothingToDeploy(env: EnvironmentRecord, sha: string, pr?: number): Promise<number> {
  const last = pr ? undefined : await readDeployment(stateDir, env.product, env.environment);
  if (last && !last.pr) throw new Error(`this version has no Dockerfile, but ${env.product} was deployed to ${env.environment} before, so the Dockerfile is missing`);
  out({ product: env.product, environment: env.environment, sha, ...(pr ? { pr } : {}), status: 'skipped', reason: 'there is nothing to deploy yet: this version has no Dockerfile' });
  return 0;
}

function minutes(name: string, fallback: number, least: number): number {
  const v = flag(name);
  const n = v === undefined ? fallback : Number(v);
  if (!Number.isFinite(n) || n < least || n > 1440) { console.error(`--${name} must be between ${least} and 1440`); process.exit(2); }
  return n;
}

async function main(): Promise<number> {
  const [cmd, sub] = positional;
  if (cmd === 'env' && sub === 'set') {
    // The factory gives every agent run this variable. An agent's own word about where it may deploy counts for nothing.
    if (onFactory()) {
      console.error('refused: an agent does not record an environment. A fleet admin records it in the Product Portal (product onboarding, Thanos environment).');
      return 1;
    }
    const cloud = need('cloud');
    const { record, errors } = validateEnvironment({
      product: need('product'), cloud, account: flag('account') ?? (cloud === 'local' ? 'local' : ''),
      region: flag('region') ?? (cloud === 'local' ? 'local' : ''), environment: need('environment'),
      credentialRef: flag('credential-ref') ?? (cloud === 'local' ? 'local' : ''), stack: flag('stack') ?? 'database-website',
      allowedFrom: flag('allow-from') ?? '', protectData: flags.get('no-protect-data') === true ? false : flags.get('protect-data') === true ? true : undefined,
      domain: flag('domain') ?? '', hostedZone: flag('hosted-zone') ?? '', projectNumber: flag('project-number') ?? '',
    });
    if (!record) { console.error(errors.join('\n')); return 2; }
    // Do not strand infrastructure: moving a product to another cloud, account or environment needs the old one destroyed first.
    const previous = await readEnvironment(stateDir, record.product);
    if (previous && (previous.cloud !== record.cloud || previous.account !== record.account || previous.environment !== record.environment)) {
      const infra = await readInfra(stateDir, previous.product, previous.environment);
      if (infra) {
        console.error(`infrastructure for ${previous.product}/${previous.environment} exists on ${previous.cloud} ${previous.account}; destroy it before moving ${previous.product} to ${record.cloud} ${record.account} / environment ${record.environment}`);
        return 1;
      }
    }
    const kept = await keepChoices(stateDir, record);
    await writeEnvironment(stateDir, kept);
    const note = inboundProblem(kept);
    out({ recorded: kept, stateDir, ...(note ? { note } : {}) });
    return 0;
  }
  if (onFactory()) {
    if (flags.has('state-dir')) { console.error('refused: on a factory Thanos reads his records from the Product Portal, not from a directory (--state-dir)'); return 1; }
    stateDir = await openPortalState(flag('product'));
    // The files cicd writes are for reading afterwards; every other working copy goes with the command.
    if (cmd !== 'cicd') process.on('exit', () => rmSync(stateDir, { recursive: true, force: true }));
  }
  if (cmd === 'env' && sub === 'show') {
    const r = await readEnvironment(stateDir, need('product'));
    if (!r) { console.error(`no environment is recorded for product ${flag('product')}`); return 1; }
    out(r);
    return 0;
  }
  if (cmd === 'switch') {
    const env = await loadEnvironment(stateDir, need('product'));
    const problem = env.cloud === 'local' ? undefined : await switchProblem(stateDir, env.product);
    if (sub === 'show') { out({ product: env.product, mayCreateAndDeploy: !problem, ...(problem ? { reason: problem } : {}) }); return problem ? 1 : 0; }
    if (sub === 'push') {
      const failed = await pushSwitch(stateDir, env);
      if (failed) { console.error(failed); return 1; }
      out({ product: env.product, mayCreateAndDeploy: !problem, copiedToCicdJob: env.cloud !== 'local' });
      return 0;
    }
    console.error('usage: node thanos/cli.ts switch show|push --product <id>');
    return 2;
  }
  if (cmd === 'check') {
    const env = await loadEnvironment(stateDir, need('product'));
    const c = await checkCredential(env);
    out(c);
    return c.status === 'reachable' ? 0 : 1;
  }
  if (cmd === 'plan') {
    const p = await plan(stateDir, await loadEnvironment(stateDir, need('product')));
    out(p);
    return p.failed ? 1 : 0;
  }
  if (cmd === 'apply') {
    out(await apply(stateDir, await loadEnvironment(stateDir, need('product')), { allowRealCloud: flags.get('allow-real-cloud') === true, allowDelete: flags.get('allow-delete') === true }));
    return 0;
  }
  if (cmd === 'destroy') {
    const env = await loadEnvironment(stateDir, need('product'));
    if (env.cloud === 'local' || flags.get('allow-real-cloud') === true) await assertNoPreviews(stateDir, env);
    await destroy(stateDir, env, { allowRealCloud: flags.get('allow-real-cloud') === true });
    const job = env.cloud === 'local' ? undefined : await readCicdJob(stateDir, env.product);
    out({ destroyed: `${env.product}/${env.environment}`, cloud: env.cloud, ...(job ? { note: `the CI/CD job ${job.job} and its roles are not part of the infrastructure and still exist` } : {}) });
    return 0;
  }
  if (cmd === 'deploy' || cmd === 'deploy-build') {
    const recorded = await loadEnvironment(stateDir, need('product'));
    const env = cmd === 'deploy-build' || flags.get('job-identity') === true ? asJob(recorded) : recorded;
    const allowRealCloud = flags.get('allow-real-cloud') === true;
    deploying = { env, sha: flag('sha'), ...(flag('pr') ? { pr: Number(flag('pr')) } : {}) };
    // Before a build is read, an image pushed or a turn taken.
    if (allowRealCloud) await assertMayCreate(stateDir, env);
    let input: DeployInput;
    if (cmd === 'deploy-build') {
      if (env.cloud !== 'aws') { console.error('deploy-build is for AWS environments'); return 2; }
      if (!allowRealCloud) { console.error('refusing to deploy to real AWS resources without --allow-real-cloud'); return 1; }
      let build;
      try { build = await readBuild(env, need('build-id'), { project: need('build-project'), repo: flag('repo'), branch: flag('branch') ?? 'main' }); } catch (e) {
        // A pull request that does not build is its author's to fix, and GitHub shows it there. A merge that does not is a failed deploy.
        if (e instanceof BuildRefused) deploying = { env, sha: e.sha, pr: e.pr };
        if (!(e instanceof BuildRefused && e.failed && e.pr)) throw e;
        out({ product: env.product, environment: env.environment, sha: e.sha, pr: e.pr, status: 'skipped', reason: e.message });
        return 0;
      }
      deploying = { env, sha: build.sha, pr: build.pr };
      const image = await pushVerifiedImage(env, build);
      if (!image) return await nothingToDeploy(env, build.sha, build.pr);
      input = { stateDir, env, sha: build.sha, pr: build.pr, image, allowRealCloud };
    } else {
      if (flags.get('no-dockerfile') === true) return await nothingToDeploy(env, need('sha'));
      input = { stateDir, env, sha: need('sha'), pr: flag('pr') ? Number(flag('pr')) : undefined, buildDir: flag('build-dir') ? resolve(flag('build-dir')!) : undefined, image: flag('image'), allowRealCloud };
    }
    const publish = cmd === 'deploy-build' || flags.get('publish') === true;
    if (flags.get('take-turn') === true && (env.cloud === 'local' || allowRealCloud)) {
      const repo = flag('repo') ?? ciContext().repo;
      const { pr, sha } = input;
      const t = await deployInTurn(input, {
        publish, waitMinutes: minutes('wait-minutes', DEFAULT_WAIT_MINUTES, 0), testMinutes: minutes('turn-minutes', DEFAULT_TEST_MINUTES, 1),
        pollMs: Number(process.env.BCL_TURN_POLL_SECONDS) * 1000 || undefined,
        superseded: repo && pr ? () => pullMovedOn(repo, pr, sha) : undefined,
        finished: repo ? async (h, takenAt) => h.pr !== undefined && (Boolean(await pullMovedOn(repo, h.pr, h.sha)) || await testedSince(repo, h.pr, h.sha, takenAt)) : undefined,
      });
      if ('record' in t) return report(t.record);
      if (t.notDeployed === 'superseded') { out({ product: env.product, environment: env.environment, sha, pr, status: 'skipped', reason: t.reason }); return 0; }
      // Told on the pull request; not a deployment record, because the environment holds another version.
      return report({ product: env.product, environment: env.environment, cloud: env.cloud, url: null, sha, ...(pr ? { pr } : {}), deployedBy: 'thanos', via: viaOf(env), status: 'failed', reason: t.reason, deployedAt: new Date().toISOString() });
    }
    if (flags.get('ignore-turn') !== true && (env.cloud === 'local' || allowRealCloud)) await assertNoOtherTurn(input);
    const r = await deploy(input);
    if (publish) await publishDeployment(stateDir, env);
    return report(r);
  }
  if (cmd === 'preview') {
    const env = await loadEnvironment(stateDir, need('product'));
    const allowRealCloud = flags.get('allow-real-cloud') === true;
    const repo = flag('repo');
    if (sub === 'config') {
      const [on, off] = [flags.get('enable') === true, flags.get('disable') === true];
      if (on && off) { console.error('give --enable or --disable, not both'); return 2; }
      const change = { ...(on || off ? { enabled: on } : {}), ...(flag('max') ? { max: Number(flag('max')) } : {}), ...(flag('max-age-hours') ? { maxAgeHours: Number(flag('max-age-hours')) } : {}) };
      out(Object.keys(change).length ? await setPreviewSettings(stateDir, env.product, change) : await previewSettings(stateDir, env.product));
      return 0;
    }
    if (sub === 'list') { out(await listPreviews(stateDir, env)); return 0; }
    if (sub === 'up') {
      const [pr, sha] = [Number(need('pr')), need('sha')];
      try {
        return await report(await previewUp({ stateDir, env, pr, sha, buildDir: flag('build-dir') ? resolve(flag('build-dir')!) : undefined, image: flag('image'), allowRealCloud, waitMinutes: minutes('wait-minutes', 60, 0), superseded: repo ? () => pullMovedOn(repo, pr, sha) : undefined }));
      } catch (e) {
        if (!(e instanceof NoImage)) throw e;
        out({ product: env.product, environment: 'pr-' + pr, sha, pr, status: 'skipped', reason: e.message });
        return 0;
      }
    }
    if (sub === 'down') { const pr = Number(need('pr')); await previewDown({ stateDir, env, pr, allowRealCloud }); out({ removed: pr }); return 0; }
    if (sub === 'sweep') {
      const r = await previewSweep({ stateDir, env, allowRealCloud, isClosed: repo ? pullClosed(repo) : undefined });
      out(r);
      return r.failed.length ? 1 : 0;
    }
    if (sub === 'sync') {
      const r = await previewSync({ stateDir, env, allowRealCloud, repo: need('repo') });
      const posted = [];
      for (const d of r.created) posted.push({ pr: d.pr, ...await postDeployRecord(repo!, d.pr, d).catch((e: Error) => ({ posted: false, detail: 'not posted on the pull request: ' + e.message })) });
      out({ ...r, posted });
      return r.failed.length || r.created.some((d) => d.status !== 'deployed') ? 1 : 0;
    }
    console.error('usage: node thanos/cli.ts preview config|up|list|down|sweep|sync ...');
    return 2;
  }
  if (cmd === 'turn') {
    const env = await loadEnvironment(stateDir, need('product'));
    const store = await turnStore({ stateDir, env });
    if (sub === 'show') {
      const t = (await store.read<Turn>())?.value;
      out(isActive(t) ? { free: false, ...t } : { free: true });
      return 0;
    }
    if (sub === 'release') { out(await releaseTurn(store, { pr: Number(need('pr')), sha: need('sha') })); return 0; }
    console.error('usage: node thanos/cli.ts turn show|release ...');
    return 2;
  }
  if (cmd === 'deployment') {
    const env = await loadEnvironment(stateDir, need('product'));
    if (flags.get('refresh') === true) await fetchDeployment(stateDir, env);
    const d = await readDeployment(stateDir, env.product, env.environment);
    if (!d) { console.error(`no deployment is recorded for ${env.product}/${env.environment}`); return 1; }
    out(d);
    return 0;
  }
  if (cmd === 'cicd') {
    const env = await loadEnvironment(stateDir, need('product'));
    if (flags.get('create') === true && flags.get('allow-real-cloud') === true) await assertMayCreate(stateDir, env);
    const dir = resolve(flag('out') ?? join(stateDir, 'cicd', env.product));
    await mkdir(dir, { recursive: true });
    const recordedJob = await readCicdJob(stateDir, env.product);
    const files = env.cloud === 'gcp'
      ? { ...((await previewSettings(stateDir, env.product)).enabled ? { 'cloudbuild-pr.yaml': gcpPullBuild(env) } : {}), 'cloudbuild.yaml': gcpCloudBuild(env, undefined, flag('repo') ?? recordedJob?.repo, recordedJob?.githubApp, recordedJob?.wake) }
      : { 'buildspec-build.yml': awsImageBuildspec(env), 'buildspec-deploy.yml': awsBuildspec(env, { repo: flag('repo') ?? recordedJob?.repo, branch: flag('branch') ?? recordedJob?.branch, wake: Boolean(recordedJob?.wake) }) };
    for (const [f, body] of Object.entries(files)) await writeFile(join(dir, f), body);
    const written = Object.keys(files).map((f) => join(dir, f));
    if (flags.get('status') === true) {
      const st = await cicdStatus(stateDir, env);
      out({ written, cicdJob: st });
      return st.status === 'exists' ? 0 : 1;
    }
    if (flags.get('create') === true) {
      const repo = flag('repo');
      if (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) { console.error('--repo must be owner/repo'); return 2; }
      const appId = flag('github-app-id');
      const keySecret = flag('github-key-secret');
      if ((appId && !keySecret) || (!appId && keySecret)) { console.error('--github-app-id and --github-key-secret go together'); return 2; }
      if (appId && !/^[0-9]{1,20}$/.test(appId)) { console.error('--github-app-id must be the numeric GitHub App id'); return 2; }
      if (keySecret && !/^(arn:aws:secretsmanager:[A-Za-z0-9:/_-]{1,200}|[A-Za-z0-9_/-]{1,255})$/.test(keySecret)) { console.error('--github-key-secret must be the name (or AWS ARN) of a secret, never the key itself'); return 2; }
      if (keySecret && keySecret.includes('PRIVATE')) { console.error('--github-key-secret must be the name (or AWS ARN) of a secret, never the key itself'); return 2; }
      const installationId = flag('github-installation-id');
      if (installationId && !/^[0-9]{1,20}$/.test(installationId)) { console.error('--github-installation-id must be numeric'); return 2; }
      const githubApp = appId && keySecret ? { appId, keySecret, ...(installationId ? { installationId } : {}) } : undefined;
      const wakeFlags = [flag('wake-url'), flag('wake-agent'), flag('wake-secret')] as const;
      const [url, agent, secret] = wakeFlags;
      if (wakeFlags.some(Boolean) && !(url && agent && secret)) { console.error('--wake-url, --wake-agent and --wake-secret go together'); return 2; }
      const wake = url && agent && secret ? { url, agent, secret } : undefined;
      const bad = wake && wakeRefProblem(wake);
      if (bad) { console.error(bad); return 2; }
      const job = await createCicdJob(stateDir, env, { repo, branch: flag('branch'), allowRealCloud: flags.get('allow-real-cloud') === true, githubApp, wake });
      // The written spec is the one the job uses, including the GitHub App reference when the job has one.
      if (env.cloud === 'gcp') await writeFile(join(dir, 'cloudbuild.yaml'), gcpCloudBuild(env, undefined, repo ?? job.job?.repo, job.job?.githubApp, job.job?.wake));
      out({ written, cicdJob: job });
      return job.status === 'failed' ? 1 : 0;
    }
    out({ written, cicd: env.cloud === 'gcp' ? 'cloud-build' : env.cloud === 'aws' ? 'codebuild' : 'local (AWS CodeBuild template shown)' });
    return 0;
  }
  if (cmd === 'readiness') {
    const items = await readiness(stateDir, flag('product'));
    out(items);
    return items.every((i) => i.state === 'ready') ? 0 : 1;
  }
  console.error('usage: node thanos/cli.ts env set|env show|switch|check|plan|apply|destroy|deploy|deploy-build|turn|preview|deployment|cicd|readiness ...');
  return 2;
}

/** Tells the job's own steps that this command has said what it had to say. Without it they start Thanos (wake.ts). */
function end(code: number): never {
  if (process.env.BCL_JOB_ENDED_FILE) { try { writeFileSync(process.env.BCL_JOB_ENDED_FILE, ''); } catch { /* they start him */ } }
  process.exit(code);
}

main().then(end, async (e) => {
  const reason = (e as Error).message;
  console.error(reason);
  // Off is a decision, not a failure: Thanos could do nothing about it.
  if (!ciContext().ci || askedForThanos || e instanceof ThanosOff) return end(1);
  // Not even the product's records could be read. The job's own steps start him: they know the product without them.
  if (!deploying) process.exit(1);
  const { env, sha, pr } = deploying;
  // Not a deployment record: what the environment runs now is not known here.
  if (sha) await report({ product: env.product, environment: env.environment, cloud: env.cloud, url: null, sha, ...(pr ? { pr } : {}), deployedBy: 'thanos', via: viaOf(env), status: 'failed', reason, deployedAt: new Date().toISOString() });
  else console.error((await startThanos({ product: env.product, environment: env.environment, cloud: env.cloud, reason, ...(pr ? { pr } : {}), repo: flag('repo') ?? ciContext().repo }))?.detail);
  end(1);
}).catch((e) => { console.error((e as Error).message); process.exit(1); });
