// A preview environment for each pull request (docs/thanos-environments.md section 5b). Off by default. A preview is
// the product's environment pr-<number>, made with the same apply, deploy and destroy as any other. One shared record
// counts them: a place is reserved before anything is created and freed only after everything is gone.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pullMovedOn } from './pr-post.ts';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { deployInTurn } from './deploy-in-turn.ts';
import { run, type Exec } from './exec.ts';
import { apply, destroy, RealCloudRefused } from './provision.ts';
import { assertProductSlug, infraUsable, namesOf, readInfra, withNames, writeJson, type DeploymentRecord, type EnvironmentRecord } from './record.ts';
import { sinkOf } from './results.ts';
import { sharedStore } from './shared-store.ts';
import { assertMayCreate } from './switch.ts';

export interface PreviewSettings { enabled: boolean; max: number; maxAgeHours: number }
export interface Preview { pr: number; environment: string; sha: string; createdAt: string; expiresAt: string }
interface PreviewList { previews: Preview[] }

const DEFAULTS: PreviewSettings = { enabled: false, max: 2, maxAgeHours: 24 };
export const previewSettingsPath = (stateDir: string, product: string) => join(stateDir, 'environments', product, 'previews.json');

function within(name: string, v: unknown, most: number): void {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > most) throw new Error(`${name} must be a whole number between 1 and ${most}`);
}

export async function previewSettings(stateDir: string, product: string): Promise<PreviewSettings> {
  assertProductSlug(product);
  let s: Partial<PreviewSettings>;
  try { s = JSON.parse(await readFile(previewSettingsPath(stateDir, product), 'utf8')) as Partial<PreviewSettings>; } catch (e) {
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
  if (env.cloud === 'gcp') throw new Error('previews are not available on Google Cloud yet (docs/thanos-environments.md section 5b)');
  // A preview has a database of its own and is removed again, so it never takes the main environment's data protection.
  const { names: _main, protectData: _kept, domain: _name, hostedZone: _zone, ...rest } = env;
  return { ...rest, environment: 'pr-' + pr };
}

function allowed(env: EnvironmentRecord, allowRealCloud: boolean | undefined, what: string): void {
  if (env.cloud !== 'local' && !allowRealCloud) throw new RealCloudRefused(`refusing to ${what} real ${env.cloud.toUpperCase()} resources without --allow-real-cloud`);
}

/** The list lives with the product's main environment, whatever machine asks. */
async function listStore(stateDir: string, env: EnvironmentRecord, exec: Exec) {
  return sharedStore(stateDir, await withNames(stateDir, env), 'previews', exec);
}

async function changeList(stateDir: string, env: EnvironmentRecord, exec: Exec, change: (now: Preview[]) => Preview[]): Promise<void> {
  const store = await listStore(stateDir, env, exec);
  for (;;) {
    const now = await store.read<PreviewList>();
    const previews = change(now?.value.previews ?? []);
    if (!await store.write({ previews }, now?.version ?? null)) continue;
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
  superseded?: () => Promise<string | undefined>;
}

/** The image the deploy job stored for this commit (section 4a), by digest. Only that job can write to the image store. */
async function storedImage(env: EnvironmentRecord, sha: string, exec: Exec): Promise<string> {
  const c = await resolveCredentialAsync('aws', env.credentialRef);
  if (!c.ok && c.via === 'keymaster') throw new Error(c.reason);
  const repo = namesOf(env).prefix;
  const r = await exec('aws', ['ecr', 'describe-images', '--repository-name', repo, '--image-ids', 'imageTag=' + sha, '--region', env.region, '--output', 'json', ...c.args], { env: credentialChildEnv(c) });
  let digest: string | undefined;
  try { digest = (JSON.parse(r.stdout) as { imageDetails?: Array<{ imageDigest?: string }> }).imageDetails?.[0]?.imageDigest; } catch { /* reported below */ }
  if (r.code !== 0 || !digest) throw new Error(`there is no checked build of ${sha.slice(0, 12)} in the image store of ${env.product} yet`);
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
  const image = env.cloud === 'aws' ? input.image ?? await storedImage(env, sha, exec) : undefined;

  const full = async () => {
    const list = await listPreviews(stateDir, env, exec);
    return !list.some((p) => p.pr === pr) && list.length >= settings.max;
  };
  if (await full()) await previewSweep({ stateDir, env, allowRealCloud }, exec);
  await changeList(stateDir, env, exec, (now) => {
    if (now.some((p) => p.pr === pr)) return now.map((p) => (p.pr === pr ? { ...p, sha } : p));
    if (now.length >= settings.max) throw new Error(`${now.length} of ${settings.max} previews of ${env.product} exist (${now.map((p) => '#' + p.pr).join(', ')}); remove one with thanos preview down, or test ${'#' + pr} in the main environment`);
    const at = Date.now();
    return [...now, { pr, environment: preview.environment, sha, createdAt: new Date(at).toISOString(), expiresAt: new Date(at + settings.maxAgeHours * 3_600_000).toISOString() }];
  });

  const infra = await readInfra(stateDir, preview.product, preview.environment);
  if (!infra || (infra.status ?? 'ready') !== 'ready') await apply(stateDir, preview, { allowRealCloud }, exec);
  // A turn in the preview's own environment keeps two commits of one pull request from deploying at once.
  const r = await deployInTurn({ stateDir, env: preview, sha, pr, buildDir: input.buildDir, image, allowRealCloud }, { waitMinutes: 60, testMinutes: 60, superseded: input.superseded }, exec);
  if ('record' in r) return r.record;
  throw new Error('not deployed: ' + r.reason);
}

export async function previewDown(input: PreviewInput, exec: Exec = run): Promise<void> {
  const preview = previewEnv(input.env, input.pr);
  allowed(input.env, input.allowRealCloud, 'destroy');
  await destroy(input.stateDir, preview, { allowRealCloud: input.allowRealCloud }, exec);
  await changeList(input.stateDir, input.env, exec, (now) => now.filter((p) => p.pr !== input.pr));
}

export interface SweepResult { removed: number[]; kept: number[]; failed: Array<{ pr: number; reason: string }> }

export async function previewSweep(input: Omit<PreviewInput, 'pr'> & { isClosed?: (pr: number, sha: string) => Promise<boolean> }, exec: Exec = run): Promise<SweepResult> {
  allowed(input.env, input.allowRealCloud, 'destroy');
  const out: SweepResult = { removed: [], kept: [], failed: [] };
  for (const p of await listPreviews(input.stateDir, input.env, exec)) {
    if (!expired(p) && !(await input.isClosed?.(p.pr, p.sha))) { out.kept.push(p.pr); continue; }
    try { await previewDown({ ...input, pr: p.pr }, exec); out.removed.push(p.pr); } catch (e) { out.failed.push({ pr: p.pr, reason: (e as Error).message }); }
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
