// A preview environment for each pull request (docs/thanos-environments.md section 5b). Off by default. A preview is
// the product's environment pr-<number>, made with the same apply, deploy and destroy as any other. One shared record
// counts them: a place is reserved before anything is created and freed only after everything is gone.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openPulls, pullMovedOn } from './pr-post.ts';
import { NO_IMAGE, pullImage } from './cicd.ts';
import { parseDataFile } from './damaged-file.ts';
import { cicdNames, readCicdJob } from './cicd-job.ts';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { deployInTurn } from './deploy-in-turn.ts';
import { run, type Exec } from './exec.ts';
import { apply, destroy, RealCloudRefused } from './provision.ts';
import { assertProductSlug, infraUsable, namesOf, readDeployment, readInfra, withNames, writeJson, type DeploymentRecord, type EnvironmentRecord } from './record.ts';
import { sinkOf } from './results.ts';
import { sharedStore } from './shared-store.ts';
import { assertMayCreate } from './switch.ts';

export interface PreviewSettings { enabled: boolean; max: number; maxAgeHours: number }
export interface Preview { pr: number; environment: string; sha: string; createdAt: string; expiresAt: string }
/** `aged`: the version a pull request had when its preview reached its age. It gets no other one until it has a new commit. */
interface PreviewList { previews: Preview[]; aged?: Array<{ pr: number; sha: string }> }

const DEFAULTS: PreviewSettings = { enabled: false, max: 2, maxAgeHours: 24 };
export const previewSettingsPath = (stateDir: string, product: string) => join(stateDir, 'environments', product, 'previews.json');

function within(name: string, v: unknown, most: number): void {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > most) throw new Error(`${name} must be a whole number between 1 and ${most}`);
}

export async function previewSettings(stateDir: string, product: string): Promise<PreviewSettings> {
  assertProductSlug(product);
  let s: Partial<PreviewSettings>;
  const file = previewSettingsPath(stateDir, product);
  try { s = parseDataFile(await readFile(file, 'utf8'), file) as Partial<PreviewSettings>; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULTS };
    throw e;
  }
  const out = { enabled: s.enabled === true, max: s.max ?? DEFAULTS.max, maxAgeHours: s.maxAgeHours ?? DEFAULTS.maxAgeHours };
  within('the maximum number of previews', out.max, 10);
  within('the maximum age in hours', out.maxAgeHours, 168);
  return out;
}

export async function setPreviewSettings(stateDir: string, product: string, change: Partial<PreviewSettings>): Promise<PreviewSettings> {
  const next = { ...await previewSettings(stateDir, product), ...change };
  within('the maximum number of previews', next.max, 10);
  within('the maximum age in hours', next.maxAgeHours, 168);
  await writeJson(previewSettingsPath(stateDir, product), next);
  await sinkOf(stateDir)?.previews(product, { settings: next });
  return next;
}

const NAME = /^pr-[0-9]+$/;

export function previewEnv(env: EnvironmentRecord, pr: number): EnvironmentRecord {
  if (!Number.isInteger(pr) || pr < 1 || pr > 999_999_999) throw new Error('--pr must be a pull request number');
  if (NAME.test(env.environment)) throw new Error(`the environment ${env.environment} of ${env.product} is named like a preview, so ${env.product} cannot use previews`);
  // A preview has a database of its own and is removed again, so it never takes the main environment's data protection.
  const { names: _main, protectData: _kept, domain: _name, hostedZone: _zone, ...rest } = env;
  return { ...rest, environment: 'pr-' + pr, ...(env.cloud === 'gcp' ? { mainConnector: namesOf(env).connector } : {}) };
}

function allowed(env: EnvironmentRecord, allowRealCloud: boolean | undefined, what: string): void {
  if (env.cloud !== 'local' && !allowRealCloud) throw new RealCloudRefused(`refusing to ${what} real ${env.cloud.toUpperCase()} resources without --allow-real-cloud`);
}

/** The list lives with the product's main environment, whatever machine asks. */
async function listStore(stateDir: string, env: EnvironmentRecord, exec: Exec) {
  return sharedStore(stateDir, await withNames(stateDir, env), 'previews', exec);
}

async function changeList(stateDir: string, env: EnvironmentRecord, exec: Exec, change: (now: Preview[]) => Preview[], aged?: { add?: { pr: number; sha: string }; keep?: (pr: number) => boolean }): Promise<void> {
  const store = await listStore(stateDir, env, exec);
  for (;;) {
    const now = await store.read<PreviewList>();
    const previews = change(now?.value.previews ?? []);
    const old = (now?.value.aged ?? []).filter((a) => a.pr !== aged?.add?.pr && (aged?.keep?.(a.pr) ?? true));
    const list: PreviewList = { previews, aged: aged?.add ? [...old, aged.add] : old };
    if (!list.aged?.length) delete list.aged;
    if (!await store.write(list, now?.version ?? null)) continue;
    // The list in the state bucket is the one that counts; the portal's copy is for people to read.
    await sinkOf(stateDir)?.previews(env.product, { previews }).catch((e: Error) => console.error(e.message));
    return;
  }
}

export async function listPreviews(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<Preview[]> {
  const list = (await (await listStore(stateDir, env, exec)).read<PreviewList>())?.value.previews ?? [];
  return [...list].sort((a, b) => a.pr - b.pr);
}

const expired = (p: Preview) => !(Date.parse(p.expiresAt) > Date.now());

export interface PreviewInput { stateDir: string; env: EnvironmentRecord; pr: number; allowRealCloud?: boolean }
export interface PreviewUpInput extends PreviewInput {
  sha: string;
  /** local: the build directory. aws: the image; default: the checked build of this commit in the product's image store. */
  buildDir?: string;
  image?: string;
  /** How long to wait while an earlier commit of the same pull request is being deployed. */
  waitMinutes?: number;
  superseded?: () => Promise<string | undefined>;
}

/**
 * The image Cloud Build made of this commit, by digest. Only Cloud Build's own record is believed: the job that runs a pull request's code can write to
 * its image store, but not to that record. Branches are built, so the record names no pull request.
 */
async function pullBuildImage(env: EnvironmentRecord, region: string, pr: number, sha: string, exec: Exec): Promise<string> {
  const c = await resolveCredentialAsync('gcp', env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const g = (args: string[]) => exec('gcloud', [...args, '--region', region, '--project', env.account, '--format=json', ...c.args], { env: credentialChildEnv(c) });
  const name = cicdNames(env).gcpBranchTrigger;
  const t = await g(['builds', 'triggers', 'describe', name]);
  let trigger: { id?: string } | undefined;
  try { trigger = JSON.parse(t.stdout) as typeof trigger; } catch { /* reported below */ }
  if (t.code !== 0 || !trigger?.id) throw new Error(`nothing builds the pull requests of ${env.product} yet: the Cloud Build trigger ${name} does not exist. Run thanos cicd --create while previews are on`);
  const b = await g(['builds', 'list', '--filter', `buildTriggerId=${trigger.id} AND status=SUCCESS AND substitutions.COMMIT_SHA=${sha}`, '--limit', '10']);
  type Build = { buildTriggerId?: string; status?: string; substitutions?: Record<string, string>; results?: { images?: Array<{ name?: string; digest?: string }>; buildStepOutputs?: string[] } };
  let builds: Build[] = [];
  try { builds = JSON.parse(b.stdout) as Build[]; } catch { /* reported below */ }
  if (b.code !== 0 || !Array.isArray(builds)) throw new Error('the builds of pull requests could not be read: ' + (b.stderr.trim().split('\n').pop() ?? ''));
  const image = pullImage(env);
  for (const x of builds) {
    if (x.buildTriggerId !== trigger.id || x.status !== 'SUCCESS' || x.substitutions?.COMMIT_SHA !== sha) continue;
    // A build of an earlier trigger has its digest in `images`; now the build step says it (gcpPullBuild).
    const said = Buffer.from(x.results?.buildStepOutputs?.[0] ?? '', 'base64').toString('utf8').trim();
    if (said === NO_IMAGE) throw new NoImage(`pull request #${pr} has nothing to preview: ${sha.slice(0, 12)} has no Dockerfile`);
    const digest = said.startsWith(image + '@') ? said.slice(image.length + 1) : x.results?.images?.find((i) => i.name === `${image}:${sha}`)?.digest;
    if (digest && /^sha256:[0-9a-f]{64}$/.test(digest)) return `${image}@${digest}`;
  }
  throw new NotNow(`there is no finished build of ${sha.slice(0, 12)} for pull request #${pr} yet. One from a fork gets none, and one last pushed before ${name} was made needs a new commit`);
}

/** The version gets no preview now, and nothing is wrong: it is not built yet, every place is taken, or it is not wanted any more. */
class NotNow extends Error {}
/** Its build ended well and made no image, because the version has no Dockerfile. */
export class NoImage extends NotNow {}

/** The image the deploy job stored for this commit (section 4a), by digest. Only that job can write to the image store. */
async function storedImage(env: EnvironmentRecord, sha: string, exec: Exec): Promise<string> {
  const c = await resolveCredentialAsync('aws', env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const repo = namesOf(env).prefix;
  const r = await exec('aws', ['ecr', 'describe-images', '--repository-name', repo, '--image-ids', 'imageTag=' + sha, '--region', env.region, '--output', 'json', ...c.args], { env: credentialChildEnv(c) });
  let digest: string | undefined;
  try { digest = (JSON.parse(r.stdout) as { imageDetails?: Array<{ imageDigest?: string }> }).imageDetails?.[0]?.imageDigest; } catch { /* reported below */ }
  if (r.code !== 0 || !digest) throw new NotNow(`there is no checked build of ${sha.slice(0, 12)} in the image store of ${env.product} yet; a version without a Dockerfile gets none`);
  return `${env.account}.dkr.ecr.${env.region}.amazonaws.com/${repo}@${digest}`;
}

export async function previewUp(input: PreviewUpInput, exec: Exec = run): Promise<DeploymentRecord> {
  const { stateDir, pr, sha, allowRealCloud } = input;
  const env = await withNames(stateDir, input.env);
  const preview = previewEnv(env, pr);
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('sha must be the 40-character lowercase hex commit SHA being deployed');
  const settings = await previewSettings(stateDir, env.product);
  if (!settings.enabled) throw new Error(`previews are off for ${env.product}; turn them on with: thanos preview config --product ${env.product} --enable`);
  allowed(env, allowRealCloud, 'create');
  await assertMayCreate(stateDir, env);
  if (!infraUsable(await readInfra(stateDir, env.product, env.environment))) throw new Error(`the main environment ${env.product}/${env.environment} is not created; previews are counted there`);
  const image = env.cloud === 'local' ? undefined : input.image ?? await (env.cloud === 'aws' ? storedImage(env, sha, exec) : pullBuildImage(env, (await readCicdJob(stateDir, env.product))?.triggerRegion ?? 'global', pr, sha, exec));

  // Asked before anything is made, which takes a while and costs money.
  const why = await input.superseded?.();
  if (why) throw new NotNow(why);

  const full = async () => {
    const list = await listPreviews(stateDir, env, exec);
    return !list.some((p) => p.pr === pr) && list.length >= settings.max;
  };
  if (await full()) await previewSweep({ stateDir, env, allowRealCloud }, exec);
  await changeList(stateDir, env, exec, (now) => {
    if (now.some((p) => p.pr === pr)) return now.map((p) => (p.pr === pr ? { ...p, sha } : p));
    if (now.length >= settings.max) throw new NotNow(`${now.length} of ${settings.max} previews of ${env.product} exist (${now.map((p) => '#' + p.pr).join(', ')}); remove one with thanos preview down, or test ${'#' + pr} in the main environment`);
    const at = Date.now();
    return [...now, { pr, environment: preview.environment, sha, createdAt: new Date(at).toISOString(), expiresAt: new Date(at + settings.maxAgeHours * 3_600_000).toISOString() }];
  });

  const infra = await readInfra(stateDir, preview.product, preview.environment);
  if (!infra || (infra.status ?? 'ready') !== 'ready') await apply(stateDir, preview, { allowRealCloud }, exec);
  // A turn in the preview's own environment keeps two commits of one pull request from deploying at once.
  const r = await deployInTurn({ stateDir, env: preview, sha, pr, buildDir: input.buildDir, image, allowRealCloud }, { waitMinutes: input.waitMinutes ?? 60, testMinutes: 60, superseded: input.superseded }, exec);
  if ('record' in r) return r.record;
  throw new (r.notDeployed === 'superseded' ? NotNow : Error)('not deployed: ' + r.reason);
}

export async function previewDown(input: PreviewInput, exec: Exec = run, aged?: { pr: number; sha: string }): Promise<void> {
  const preview = previewEnv(await withNames(input.stateDir, input.env), input.pr);
  allowed(input.env, input.allowRealCloud, 'destroy');
  await destroy(input.stateDir, preview, { allowRealCloud: input.allowRealCloud }, exec);
  await changeList(input.stateDir, input.env, exec, (now) => now.filter((p) => p.pr !== input.pr), aged ? { add: aged } : undefined);
}

export interface SweepResult { removed: number[]; kept: number[]; failed: Array<{ pr: number; reason: string }> }

export async function previewSweep(input: Omit<PreviewInput, 'pr'> & { isClosed?: (pr: number, sha: string) => Promise<boolean> }, exec: Exec = run): Promise<SweepResult> {
  allowed(input.env, input.allowRealCloud, 'destroy');
  const out: SweepResult = { removed: [], kept: [], failed: [] };
  for (const p of await listPreviews(input.stateDir, input.env, exec)) {
    const closed = await input.isClosed?.(p.pr, p.sha);
    if (!expired(p) && !closed) { out.kept.push(p.pr); continue; }
    try { await previewDown({ ...input, pr: p.pr }, exec, closed ? undefined : { pr: p.pr, sha: p.sha }); out.removed.push(p.pr); } catch (e) { out.failed.push({ pr: p.pr, reason: (e as Error).message }); }
  }
  return out;
}

export interface SyncResult extends SweepResult { created: DeploymentRecord[]; waiting: Array<{ pr: number; reason: string }> }

/**
 * Make the previews match the open pull requests, with no decision left to anyone: remove those of closed ones and those past
 * their age, then give each open pull request that has a finished build its own, oldest first, while there are places.
 * Running it again changes nothing. A version whose deploy failed is not tried again; a new commit is.
 */
export async function previewSync(input: Omit<PreviewInput, 'pr'> & { repo: string; pulls?: typeof openPulls; closed?: (pr: number, sha: string) => Promise<boolean>; movedOn?: typeof pullMovedOn }, exec: Exec = run): Promise<SyncResult> {
  const { stateDir, env, allowRealCloud, repo } = input;
  if (env.cloud === 'local') throw new Error('preview sync is for AWS and Google Cloud; nothing builds pull requests for the local fake');
  const job = await readCicdJob(stateDir, env.product);
  if (!job?.repo) throw new Error(`no CI/CD job is recorded here for ${env.product}, so it is not known which repository its previews are for; run thanos cicd --create --repo first`);
  if (job.repo.toLowerCase() !== repo.toLowerCase()) throw new Error(`the CI/CD job of ${env.product} builds ${job.repo}, not ${repo}; nothing was changed`);
  const pulls = await (input.pulls ?? openPulls)(repo);
  const open = new Map(pulls.map((p) => [p.pr, p.sha]));
  // A list read in pages can miss one, so GitHub is asked about each before it is removed.
  const closed = input.closed ?? pullClosed(repo);
  const out: SyncResult = { ...await previewSweep({ stateDir, env, allowRealCloud, isClosed: async (pr, sha) => !open.has(pr) && closed(pr, sha) }, exec), created: [], waiting: [] };
  // Off means no new ones; what exists still goes at its time.
  if (!(await previewSettings(stateDir, env.product)).enabled) return out;
  const store = await listStore(stateDir, env, exec);
  const now = (await store.read<PreviewList>())?.value;
  if (now?.aged?.some((a) => !open.has(a.pr))) await changeList(stateDir, env, exec, (p) => p, { keep: (pr) => open.has(pr) });
  for (const { pr, sha } of pulls) {
    const has = now?.previews.find((p) => p.pr === pr);
    const last = await readDeployment(stateDir, env.product, 'pr-' + pr);
    const whole = (await readInfra(stateDir, env.product, 'pr-' + pr))?.status === 'ready';
    if (has?.sha === sha && last?.sha === sha && whole) continue;
    if (out.failed.some((f) => f.pr === pr)) continue;
    if (now?.aged?.some((a) => a.pr === pr && a.sha === sha)) { out.waiting.push({ pr, reason: 'its preview reached its age; a new commit gets another one' }); continue; }
    try {
      const r = await previewUp({ stateDir, env, pr, sha, allowRealCloud, superseded: () => (input.movedOn ?? pullMovedOn)(repo, pr, sha) }, exec);
      out.created.push(r);
      if (!out.kept.includes(pr)) out.kept.push(pr);
    } catch (e) {
      if (e instanceof NotNow) out.waiting.push({ pr, reason: e.message });
      else out.failed.push({ pr, reason: (e as Error).message });
    }
  }
  return out;
}

/** Whether GitHub says the pull request is closed. When it cannot be asked, the preview stays until its age. */
export const pullClosed = (repo: string) => async (pr: number, sha: string) => /is closed$/.test(await pullMovedOn(repo, pr, sha) ?? '');

/** The list of previews is kept with the main environment, so that one must go last. */
export async function assertNoPreviews(stateDir: string, env: EnvironmentRecord, exec: Exec = run): Promise<void> {
  if (!infraUsable(await readInfra(stateDir, env.product, env.environment))) return;
  const list = await listPreviews(stateDir, env, exec);
  if (list.length) throw new Error(`${env.product} still has previews for ${list.map((p) => '#' + p.pr).join(', ')}; remove them first with thanos preview down`);
}
