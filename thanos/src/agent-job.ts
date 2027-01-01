// One command of Thanos as a CI job (docs/agent-ci-jobs.md). On a factory he has no shell, so he starts this job in the
// product's repository and reads what it leaves. The job cannot ask the portal: he sends the records it needs and
// writes back the ones it returns. The commands and their checks are those of cli.ts; nothing here decides anything.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, type Exec } from './exec.ts';
import { jobFile, type CicdJobRecord } from './cicd-job.ts';
import { previewSettingsPath, type PreviewSettings } from './previews.ts';
import { releasedPath, type TurnReleased } from './deploy-in-turn.ts';
import { deploymentPath, infraPath, readDeployment, readInfra, validateEnvironment, writeEnvironment, writeJson, type DeploymentRecord, type EnvironmentRecord, type InfraRecord } from './record.ts';
import { scrub } from './secrets.ts';
import { switchPath } from './switch.ts';

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
/** GitHub takes 65,535 characters for all inputs of a workflow together. */
export const MAX_REQUEST = 60_000;

const sha = /^[0-9a-f]{40}$/;
const digestImage = /^[a-z0-9][A-Za-z0-9._/:-]{0,300}@sha256:[0-9a-f]{64}$/;
const slug = /^[a-z0-9][a-z0-9-]{0,40}$/;
const PREVIEW = /^pr-[1-9][0-9]{0,8}$/;
const name = /^[A-Za-z0-9_][A-Za-z0-9_./:-]{0,254}$/;

type Take = 'sha' | 'pr' | 'image' | 'allowDelete' | 'takeTurn' | 'branch' | 'wake' | 'githubApp';
interface Action { args: string[]; takes?: Take[]; needs?: Take[]; real?: boolean; repo?: boolean; /** Works on previews, so their records come and go too. */ pulls?: boolean }
/** Everything the job can do. A field that an action does not take is refused, so no request is half understood. */
const ACTIONS: Record<string, Action> = {
  check: { args: ['check'] },
  plan: { args: ['plan'] },
  apply: { args: ['apply'], takes: ['allowDelete'], real: true },
  destroy: { args: ['destroy'], real: true },
  deploy: { args: ['deploy', '--job-identity', '--publish', '--wait-minutes', '0'], takes: ['pr', 'takeTurn'], needs: ['sha', 'image'], real: true, repo: true },
  deployment: { args: ['deployment', '--refresh'] },
  'turn-show': { args: ['turn', 'show'] },
  'turn-release': { args: ['turn', 'release'], needs: ['pr', 'sha'] },
  // A pull request is built on Google Cloud only for a preview (docs/thanos-environments.md section 4a). `preview sync` asks GitHub
  // which pull requests are open, which this job may not, so Thanos names each one.
  'preview-up': { args: ['preview', 'up', '--wait-minutes', '0'], needs: ['pr', 'sha'], real: true, pulls: true },
  'preview-down': { args: ['preview', 'down'], needs: ['pr'], real: true, pulls: true },
  'preview-sweep': { args: ['preview', 'sweep'], real: true, pulls: true },
  'preview-list': { args: ['preview', 'list'] },
  'cicd-create': { args: ['cicd', '--create'], takes: ['branch', 'wake', 'githubApp'], real: true, repo: true },
  'cicd-build': { args: ['cicd', '--build'], needs: ['sha'], real: true },
  'cicd-status': { args: ['cicd', '--status'] },
  'switch-push': { args: ['switch', 'push'] },
};

export interface Records {
  environment: EnvironmentRecord;
  switch: { thanos: string; deploy: boolean };
  infrastructure?: InfraRecord;
  deployment?: DeploymentRecord;
  /** What Tessa last said she is done with, so that a deploy finds the environment free. */
  released?: TurnReleased;
  cicdJob?: CicdJobRecord;
  previewSettings?: PreviewSettings;
  /** The records of each preview, by its name such as pr-7. */
  previews?: Record<string, { infrastructure?: InfraRecord; deployment?: DeploymentRecord }>;
}
export interface ThanosRequest { action: string; product: string; args: string[]; records: Records; /** Whether it is about previews. */ pulls: boolean }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function only(v: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (!isObject(v)) throw new Error(`${what} must be an object`);
  const extra = Object.keys(v).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`${what} has an unknown field: ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  return v;
}
const matching = (v: unknown, re: RegExp, what: string): string => {
  if (typeof v !== 'string' || !re.test(v)) throw new Error(`${what} is not usable`);
  return v;
};

const FLAGS: Record<Take, (v: unknown) => string[]> = {
  sha: (v) => ['--sha', matching(v, sha, 'sha')],
  pr: (v) => { if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > 999_999_999) throw new Error('pr is not usable'); return ['--pr', String(v)]; },
  image: (v) => ['--image', matching(v, digestImage, 'image (name it with its digest)')],
  allowDelete: (v) => { if (v !== true) throw new Error('allowDelete can only be true'); return ['--allow-delete']; },
  takeTurn: (v) => { if (v !== true) throw new Error('takeTurn can only be true'); return ['--take-turn']; },
  branch: (v) => ['--branch', matching(v, /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, 'branch')],
  wake: (v) => { const w = only(v, 'wake', ['url', 'agent', 'secret']); return ['--wake-url', matching(w.url, /^https:\/\/[A-Za-z0-9:/._-]{1,290}$/, 'wake.url'), '--wake-agent', matching(w.agent, /^[a-z0-9][a-z0-9-]{0,99}$/, 'wake.agent'), '--wake-secret', matching(w.secret, name, 'wake.secret')]; },
  githubApp: (v) => {
    const g = only(v, 'githubApp', ['appId', 'keySecret', 'installationId']);
    return ['--github-app-id', matching(g.appId, /^[0-9]{1,20}$/, 'githubApp.appId'), '--github-key-secret', matching(g.keySecret, name, 'githubApp.keySecret'), ...(g.installationId === undefined ? [] : ['--github-installation-id', matching(g.installationId, /^[0-9]{1,20}$/, 'githubApp.installationId')])];
  },
};

/** The request as the job will run it, or an error that says what is wrong. `repo` is the repository the job runs in. */
export function readRequest(text: string | undefined, repo: string | undefined): ThanosRequest {
  if (!text?.trim()) throw new Error('the request is empty');
  if (text.length > MAX_REQUEST) throw new Error(`the request is longer than ${MAX_REQUEST} characters`);
  let given: unknown;
  try { given = JSON.parse(text); } catch { throw new Error('the request is not JSON'); }
  const r = only(given, 'the request', ['action', 'product', 'records', ...Object.keys(FLAGS)]);
  const action = typeof r.action === 'string' && Object.hasOwn(ACTIONS, r.action) ? ACTIONS[r.action]! : undefined;
  if (!action) throw new Error(`action must be one of ${Object.keys(ACTIONS).join(', ')}`);
  const product = matching(r.product, slug, 'product');
  const takes = [...(action.needs ?? []), ...(action.takes ?? [])];
  for (const k of Object.keys(FLAGS) as Take[]) {
    if (r[k] !== undefined && !takes.includes(k)) throw new Error(`${r.action} does not take ${k}`);
    if (r[k] === undefined && action.needs?.includes(k)) throw new Error(`${r.action} needs ${k}`);
  }
  const args = [...action.args, '--product', product, ...takes.filter((k) => r[k] !== undefined).flatMap((k) => FLAGS[k](r[k]))];
  if (action.repo) args.push('--repo', matching(repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'the repository of the job'));
  if (action.real) args.push('--allow-real-cloud');

  const records = only(r.records, 'records', ['environment', 'switch', 'infrastructure', 'deployment', 'released', 'cicdJob', 'previewSettings', 'previews']);
  const { record, errors } = validateEnvironment(isObject(records.environment) ? records.environment : {});
  if (!record) throw new Error(`the environment record is not usable: ${errors.join('; ')}`);
  if (record.product !== product) throw new Error('the environment record is of another product');
  if (record.cloud === 'local') throw new Error('a CI job is for AWS and Google Cloud');
  const s = only(records.switch, 'records.switch', ['thanos', 'deploy']);
  if (typeof s.thanos !== 'string' || typeof s.deploy !== 'boolean') throw new Error('records.switch must say thanos and deploy');
  const about = (v: unknown, environment: string, what: string) => {
    if (v !== undefined && (!isObject(v) || v.product !== product || v.environment !== environment || v.cloud !== record.cloud)) throw new Error(`${what} is not about ${product}/${environment}`);
  };
  for (const k of ['infrastructure', 'deployment', 'cicdJob'] as const) about(records[k], record.environment, `records.${k}`);
  if (records.previewSettings !== undefined) only(records.previewSettings, 'records.previewSettings', ['enabled', 'max', 'maxAgeHours']);
  if (records.previews !== undefined && !action.pulls) throw new Error(`${r.action} does not take records.previews`);
  for (const [name, v] of Object.entries(only(records.previews ?? {}, 'records.previews', Object.keys(isObject(records.previews) ? records.previews : {})))) {
    if (!PREVIEW.test(name)) throw new Error(`records.previews has a name that is no preview: ${JSON.stringify(name.slice(0, 40))}`);
    const p = only(v, `records.previews.${name}`, ['infrastructure', 'deployment']);
    for (const k of ['infrastructure', 'deployment'] as const) about(p[k], name, `records.previews.${name}.${k}`);
  }
  if (records.released !== undefined) only(records.released, 'records.released', ['pr', 'sha', 'at']);
  // The job signs in with its own short-lived identity. The reference in the record is for where Thanos himself runs.
  return { action: r.action as string, product, args, pulls: action.pulls === true, records: { ...records, environment: { ...record, credentialRef: record.cloud === 'aws' ? 'aws-default' : 'gcp-default' } } as unknown as Records };
}

/** The one role in each AWS account, and the one service account in each Google Cloud project, that the fleet's jobs work as (docs/it/cloud-access-for-ci-jobs-aws.md, -gcp.md). */
export const JOBS_ROLE = 'bcl-fleet-jobs';
/** Google Cloud: the one workload identity pool and its one provider in each project. */
export const GCP_POOL = 'bcl-fleet-jobs';
export const GCP_PROVIDER = 'github';

/** Where the job signs in, as outputs for the next step of the workflow. Taken from the checked record only. */
export function whereTo(text: string | undefined, repo: string | undefined): string {
  const e = readRequest(text, repo).records.environment;
  if (e.cloud === 'gcp') {
    if (!e.projectNumber) throw new Error(`the number of the Google Cloud project ${e.account} is not recorded, and Google asks for it when a job signs in. A fleet admin adds it to the environment of ${e.product} in the Product Portal`);
    return `gcp_provider=projects/${e.projectNumber}/locations/global/workloadIdentityPools/${GCP_POOL}/providers/${GCP_PROVIDER}\ngcp_account=${JOBS_ROLE}@${e.account}.iam.gserviceaccount.com\n`;
  }
  return `aws_role=arn:aws:iam::${e.account}:role/${JOBS_ROLE}\naws_region=${e.region}\n`;
}

async function writeRecords(dir: string, { product, records: r }: ThanosRequest): Promise<void> {
  const environment = r.environment.environment;
  await writeEnvironment(dir, r.environment);
  await writeJson(switchPath(dir, product), { product, ...r.switch });
  if (r.infrastructure) await writeJson(infraPath(dir, product, environment), r.infrastructure);
  if (r.deployment) await writeJson(deploymentPath(dir, product, environment), r.deployment);
  if (r.released) await writeJson(releasedPath(dir, product, environment), r.released);
  if (r.cicdJob) await writeJson(jobFile(dir, product), r.cicdJob);
  if (r.previewSettings) await writeJson(previewSettingsPath(dir, product), r.previewSettings);
  for (const [name, p] of Object.entries(r.previews ?? {})) {
    if (p.infrastructure) await writeJson(infraPath(dir, product, name), p.infrastructure);
    if (p.deployment) await writeJson(deploymentPath(dir, product, name), p.deployment);
  }
}

const parsed = (text: string): unknown => { try { return JSON.parse(text); } catch { return undefined; } };

/** The request as GitHub recorded it when the run was started. The calling file cannot change it, and it is in no log. */
export function givenRequest(eventFile: string | undefined): string | undefined {
  try { return (JSON.parse(readFileSync(eventFile!, 'utf8')) as { inputs?: { request?: string } }).inputs?.request; } catch { return undefined; }
}

/** Leaves why nothing ran, where the agent reads it. */
export function refuse(out: string, e: unknown): void {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'result.json'), JSON.stringify({ ok: false, refused: true, reason: scrub((e as Error).message) }, null, 2) + '\n');
}

/** Runs the request. What is known is in `out`/result.json even when the command fails; `collect` adds the records. */
export async function runRequest(text: string | undefined, o: { repo?: string; stateDir: string; out: string; exec?: Exec }): Promise<number> {
  mkdirSync(o.out, { recursive: true });
  mkdirSync(o.stateDir, { recursive: true });
  const save = (result: object) => writeFileSync(join(o.out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  let request: ThanosRequest;
  try { request = readRequest(text, o.repo); } catch (e) { refuse(o.out, e); return 2; }
  // `before` tells Thanos whether the portal still has what this job started from, so nothing newer is written over.
  const { infrastructure = null, deployment = null, cicdJob = null, previews = {} } = request.records;
  const each = Object.fromEntries(Object.entries(previews).map(([k, p]) => [k, { infrastructure: p.infrastructure ?? null, deployment: p.deployment ?? null }]));
  const about = { action: request.action, product: request.product, environment: request.records.environment.environment, account: request.records.environment.account, region: request.records.environment.region, before: { infrastructure, deployment, cicdJob, ...(request.pulls ? { previews: each } : {}) } };
  // In place before anything starts, so a job that is stopped halfway does not look finished.
  save({ ok: false, ...about, reason: 'the job stopped before the command ended' });
  await writeRecords(o.stateDir, request);
  // Arguments go to the program as they are; there is no shell between.
  const r = await (o.exec ?? run)(process.execPath, [CLI, ...request.args, '--state-dir', o.stateDir], { timeoutMs: 85 * 60_000, env: { ...process.env, BCL_FLEET_JOB: '1' } });
  save({ ok: r.code === 0, ...about, exitCode: r.code, output: parsed(scrub(r.stdout)) ?? scrub(r.stdout).slice(-20_000), ...(r.code === 0 ? {} : { reason: scrub(r.stderr).trim().slice(-4_000) || 'the command failed and gave no reason' }) });
  return r.code;
}

/** Adds the records as they are now, for Thanos to write to the portal. Also runs after a job that was stopped. */
export async function collect(o: { stateDir: string; out: string }): Promise<void> {
  const file = join(o.out, 'result.json');
  if (!existsSync(file)) return refuse(o.out, new Error('the job stopped before the command started; its log says why'));
  const result = parsed(readFileSync(file, 'utf8')) as { product?: string; environment?: string; before?: { previews?: Record<string, unknown> } };
  if (!result?.product || !result.environment) return;
  const [infrastructure, deployment] = [await readInfra(o.stateDir, result.product, result.environment), await readDeployment(o.stateDir, result.product, result.environment)];
  let cicdJob: unknown;
  try { cicdJob = parsed(readFileSync(jobFile(o.stateDir, result.product), 'utf8')); } catch { /* there is none */ }
  let previews: Record<string, unknown> | undefined;
  if (result.before?.previews) {
    const names = new Set(Object.keys(result.before.previews));
    for (const kind of ['infra', 'deployments']) {
      try { for (const f of readdirSync(join(o.stateDir, 'environments', result.product, kind))) if (PREVIEW.test(f.replace(/\.json$/, ''))) names.add(f.replace(/\.json$/, '')); } catch { /* there are none */ }
    }
    previews = {};
    for (const n of names) previews[n] = { infrastructure: await readInfra(o.stateDir, result.product, n) ?? null, deployment: await readDeployment(o.stateDir, result.product, n) ?? null };
  }
  writeFileSync(file, scrub(JSON.stringify({ ...result, records: { infrastructure: infrastructure ?? null, deployment: deployment ?? null, cicdJob: cicdJob ?? null, ...(previews ? { previews } : {}) } }, null, 2)) + '\n');
}
