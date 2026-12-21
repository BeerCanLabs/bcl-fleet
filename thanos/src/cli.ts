// Thanos command line (docs/thanos-environments.md).
//   node thanos/cli.ts env set --product <id> --cloud aws|gcp|local [--account <id>] [--region <r>] --environment <name> --credential-ref <ref> [--state-dir <dir>]
//   node thanos/cli.ts env show --product <id>
//   node thanos/cli.ts check --product <id>
//   node thanos/cli.ts plan --product <id>
//   node thanos/cli.ts apply --product <id> [--allow-real-cloud]
//   node thanos/cli.ts destroy --product <id> [--allow-real-cloud]
//   node thanos/cli.ts deploy --product <id> --sha <40 hex> [--build-dir <dir> | --image <image>] [--pr <n>] [--allow-real-cloud]
//   node thanos/cli.ts deployment --product <id>
//   node thanos/cli.ts cicd --product <id> [--out <dir>] [--create [--repo <owner/repo>] [--branch <name>] [--allow-real-cloud] | --status] [on create: --github-app-id <id> --github-key-secret <secret> [--github-installation-id <id>]]
//   deploy also takes [--repo <owner/repo>] to post the deploy record on the pull request (--pr <n>) with Thanos's GitHub App
//   node thanos/cli.ts readiness [--product <id>]
// Prints names and references only, never secret values.

import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { awsBuildspec, gcpCloudBuild } from './cicd.ts';
import { deploy } from './deploy.ts';
import { apply, checkCredential, destroy, loadEnvironment, plan } from './provision.ts';
import { readiness } from './readiness.ts';
import { cicdStatus, createCicdJob, readCicdJob } from './cicd-job.ts';
import { postDeployRecord, pullsForCommit, type PostResult as PostOutcome } from './pr-post.ts';
import { ciContext } from './ci-context.ts';
import { defaultStateDir, readDeployment, readEnvironment, readInfra, validateEnvironment, writeEnvironment } from './record.ts';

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
const stateDir = resolve(flag('state-dir') ?? defaultStateDir());
const out = (v: unknown) => console.log(JSON.stringify(v, null, 2));

function need(n: string): string {
  const v = flag(n);
  if (!v) { console.error(`missing --${n}`); process.exit(2); }
  return v;
}

async function main(): Promise<number> {
  const [cmd, sub] = positional;
  if (cmd === 'env' && sub === 'set') {
    const cloud = need('cloud');
    const { record, errors } = validateEnvironment({
      product: need('product'), cloud, account: flag('account') ?? (cloud === 'local' ? 'local' : ''),
      region: flag('region') ?? (cloud === 'local' ? 'local' : ''), environment: need('environment'),
      credentialRef: flag('credential-ref') ?? (cloud === 'local' ? 'local' : ''), stack: flag('stack') ?? 'database-website',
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
    await writeEnvironment(stateDir, record);
    out({ recorded: record, stateDir });
    return 0;
  }
  if (cmd === 'env' && sub === 'show') {
    const r = await readEnvironment(stateDir, need('product'));
    if (!r) { console.error(`no environment is recorded for product ${flag('product')}`); return 1; }
    out(r);
    return 0;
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
    out(await apply(stateDir, await loadEnvironment(stateDir, need('product')), { allowRealCloud: flags.get('allow-real-cloud') === true }));
    return 0;
  }
  if (cmd === 'destroy') {
    const env = await loadEnvironment(stateDir, need('product'));
    await destroy(stateDir, env, { allowRealCloud: flags.get('allow-real-cloud') === true });
    out({ destroyed: `${env.product}/${env.environment}`, cloud: env.cloud });
    return 0;
  }
  if (cmd === 'deploy') {
    const env = await loadEnvironment(stateDir, need('product'));
    const r = await deploy({ stateDir, env, sha: need('sha'), pr: flag('pr') ? Number(flag('pr')) : undefined, buildDir: flag('build-dir') ? resolve(flag('build-dir')!) : undefined, image: flag('image'), allowRealCloud: flags.get('allow-real-cloud') === true });
    const ci = ciContext();
    let repo = flag('repo') ?? ci.repo;
    let pr = flag('pr') ? Number(flag('pr')) : ci.pr;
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
    if (posted && pr && !r.pr) out({ ...r, pr, pullRequest: posted });
    else if (posted) out({ ...r, pullRequest: posted });
    else out(r);
    return r.status === 'deployed' ? 0 : 1;
  }
  if (cmd === 'deployment') {
    const env = await loadEnvironment(stateDir, need('product'));
    const d = await readDeployment(stateDir, env.product, env.environment);
    if (!d) { console.error(`no deployment is recorded for ${env.product}/${env.environment}`); return 1; }
    out(d);
    return 0;
  }
  if (cmd === 'cicd') {
    const env = await loadEnvironment(stateDir, need('product'));
    const dir = resolve(flag('out') ?? join(stateDir, 'cicd', env.product));
    await mkdir(dir, { recursive: true });
    const recordedJob = env.cloud === 'gcp' ? await readCicdJob(stateDir, env.product) : undefined;
    const files = env.cloud === 'gcp' ? { 'cloudbuild.yaml': gcpCloudBuild(env, 'bcl-fleet', flag('repo') ?? recordedJob?.repo, recordedJob?.githubApp) } : { 'buildspec-deploy.yml': awsBuildspec(env) };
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
      const job = await createCicdJob(stateDir, env, { repo, branch: flag('branch'), allowRealCloud: flags.get('allow-real-cloud') === true, githubApp });
      // The written spec is the one the job uses, including the GitHub App reference when the job has one.
      if (env.cloud === 'gcp') await writeFile(join(dir, 'cloudbuild.yaml'), gcpCloudBuild(env, 'bcl-fleet', repo ?? job.job?.repo, job.job?.githubApp));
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
  console.error('usage: node thanos/cli.ts env set|env show|check|plan|apply|destroy|deploy|deployment|cicd|readiness ...');
  return 2;
}

main().then((code) => process.exit(code), (e) => { console.error((e as Error).message); process.exit(1); });
