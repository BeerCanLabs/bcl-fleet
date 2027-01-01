// One cloud for every product (docs/thanos-environments.md section 2, "The fleet's cloud"). A fleet admin connects a cloud once,
// with the record of the fleet's test product. Every other product without a record of its own works in the same account,
// with resources, state and a CI/CD job of its own. Its record is written when Thanos or Tessa first asks for it, so what he creates
// stays where he began when the fleet's cloud changes later.

import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { ChangeQueue } from '../data-folder-write.ts';
import { readCicdJob } from '../../../thanos/src/cicd-job.ts';
import { environmentNeeds, infraMayExist, isSlug, readDeployment, readEnvironment, readInfra, writeEnvironment, writeJson, type EnvironmentRecord } from '../../../thanos/src/record.ts';
import type { ProductCloud } from './steps.ts';
import type { ThanosSwitch } from '../../../thanos/src/switch.ts';
import type { WakeRef } from '../../../thanos/src/wake.ts';

/** One change of environment records at a time, so a fleet admin's own record is never written over by a shared one. */
export const environmentChanges = new ChangeQueue();

/** Says that the record of a product was taken from the fleet's. No fleet admin made it. */
export const sharedMark = (stateDir: string, product: string): string => join(stateDir, 'environments', product, 'shared.json');

const CONNECT = 'A fleet admin connects a cloud once, in fleet setup ("Connect the cloud account for Thanos"). Every product then uses it.';

const NOT_ON = 'Thanos may not create and deploy. A fleet admin turns it on in fleet setup ("Let Thanos create and deploy").';

export type Shared = { environment: EnvironmentRecord; shared: boolean; /** It is not written yet, or the fleet's changed before anything was created. */ write: boolean } | { none: string };

/** The fleet's record as another product has it. The domain and its zone are one product's, so they never go along. */
function fromFleet(fleet: EnvironmentRecord, product: string): EnvironmentRecord {
  const { domain: _domain, hostedZone: _zone, credentialChangedAt: _changed, names: _names, ...rest } = fleet;
  return { ...rest, product };
}

const same = (a: EnvironmentRecord, b: EnvironmentRecord): boolean => {
  const key = ({ updatedAt: _at, credentialChangedAt: _changed, ...r }: EnvironmentRecord) => JSON.stringify(Object.entries(r).sort(([x], [y]) => (x < y ? -1 : 1)));
  return key(a) === key(b);
};

/** Where Thanos deploys a product: its own record, else the fleet's cloud, else why there is none. Writes nothing. `fleet`: the fleet's test product. */
export async function environmentOf(stateDir: string, product: string, fleet: string | undefined): Promise<Shared> {
  const own = await readEnvironment(stateDir, product);
  const taken = own !== undefined && existsSync(sharedMark(stateDir, product));
  if (own && !taken) return { environment: own, shared: false, write: false };
  if (!own && product === fleet) return { none: CONNECT };
  const from = fleet ? await readEnvironment(stateDir, fleet) : undefined;
  // What exists, or may exist, stays where it is.
  if (own && (!from || from.cloud === 'local' || infraMayExist(await readInfra(stateDir, product, own.environment)))) return { environment: own, shared: true, write: false };
  if (!from || from.cloud === 'local') return { none: CONNECT };
  const next = fromFleet(from, product);
  return own && same(own, next) ? { environment: own, shared: true, write: false } : { environment: next, shared: true, write: true };
}

/** Where the product's work is deployed, for its list of what is left. Undefined: the fleet does not deploy it. Writes nothing. */
export async function productCloud(stateDir: string, product: string, fleet: string | undefined, may: ThanosSwitch): Promise<ProductCloud | undefined> {
  if (!may.deploy && may.thanos !== 'unreadable') return undefined;
  if (!isSlug(product)) return { state: 'missing', why: 'The id of this product is longer than 41 characters, so Thanos can keep no environment for it.' };
  let at: Shared;
  try { at = await environmentOf(stateDir, product, fleet); } catch (e) { return { state: 'missing', why: `Where Thanos deploys it could not be read: ${(e as Error).message}` }; }
  if ('none' in at) return { state: 'missing', why: at.none };
  if (at.environment.cloud === 'local') return { state: 'there' };
  const infra = await readInfra(stateDir, product, at.environment.environment).catch(() => undefined);
  if (infra?.appliedAt && infra.status !== 'destroying' && infra.status !== 'destroy-failed') return { state: 'there' };
  if (may.thanos !== 'on') return { state: 'missing', why: NOT_ON };
  const needs = sharedNeeds(at.environment);
  if (needs) return { state: 'missing', why: needs };
  if (infra?.status?.startsWith('destroy') || (!infra && await readCicdJob(stateDir, product))) return { state: 'removed' };
  if (infra?.status === 'failed') return { state: 'failed', why: endSentence(infra.reason ?? 'no reason was recorded') };
  return { state: 'waits' };
}

/**
 * Whether a merge of this product would be deployed: its infrastructure and its CI/CD job are recorded, or something was deployed already.
 * Flo has Thanos make them before she merges the first story. Undefined: the product is not deployed by the fleet.
 */
export async function deploySetup(stateDir: string, product: string, fleet: string | undefined, may: ThanosSwitch): Promise<{ state: ProductCloud['state']; why?: string } | undefined> {
  if (!may.deploy) return undefined;
  const at = await environmentOf(stateDir, product, fleet);
  if (!('none' in at) && await readDeployment(stateDir, product, at.environment.environment).catch(() => undefined)) return { state: 'there' };
  const cloud = await productCloud(stateDir, product, fleet, may);
  if (cloud?.state !== 'there' || 'none' in at || at.environment.cloud === 'local') return cloud;
  const job = await readCicdJob(stateDir, product).catch(() => undefined);
  return { state: job?.environment === at.environment.environment && !job.notes?.some((n) => NOT_DONE.test(n)) ? 'there' : 'waits' };
}
/** As the CI/CD job's record says that a part of it failed (thanos/src/cicd-job.ts). */
const NOT_DONE = /\bnot (granted|created|updated)\b/;

const endSentence = (s: string): string => (/[.!?]$/.test(s.trim()) ? s.trim() : `${s.trim()}.`);

/** What a fleet admin still has to record before Thanos can create this product's environment, in one sentence. */
function sharedNeeds(env: EnvironmentRecord): string | undefined {
  if (env.cloud === 'gcp' && !env.projectNumber) return 'The number of the Google Cloud project is not recorded. A fleet admin adds it in fleet setup, with the cloud account.';
  const needs = environmentNeeds(env);
  return needs && `A fleet admin has to complete the product's environment: ${needs.text}`;
}

/**
 * The same, and the record is kept when it is not there yet. Only where Thanos may create and deploy for the product: else nothing
 * is written. Asked twice, or by two at once, it writes the same one.
 */
export async function ensureEnvironment(stateDir: string, product: string, fleet: string | undefined, may: ThanosSwitch): Promise<Shared & { written?: true }> {
  const found = await environmentOf(stateDir, product, fleet);
  if ('none' in found || !found.write) return found;
  if (!may.deploy) return { none: `Deploys are off for ${product}. The product owner turns them on in the product's settings.` };
  if (may.thanos !== 'on') return { none: NOT_ON };
  return environmentChanges.run(async () => {
    const now = await environmentOf(stateDir, product, fleet);
    if ('none' in now || !now.write) return now;
    const environment = { ...now.environment, updatedAt: new Date().toISOString() };
    // The mark first: a record without it would count as a fleet admin's own.
    await writeJson(sharedMark(stateDir, product), { from: fleet, at: environment.updatedAt });
    await writeEnvironment(stateDir, environment);
    return { environment, shared: true, write: false, written: true };
  });
}

/** A fleet admin recorded one for this product. Called inside environmentChanges. */
export const ownFromNow = (stateDir: string, product: string): Promise<void> => rm(sharedMark(stateDir, product), { force: true });

/**
 * The hook that a failed deploy of the fleet's test product starts Thanos with, for the job of a product in the same account: the
 * name of its secret, never the secret. His GitHub App key is not passed on: a job that can read it could act in every repo.
 */
export async function sharedWake(stateDir: string, env: EnvironmentRecord, fleet: string | undefined): Promise<WakeRef | undefined> {
  if (!fleet || !isSlug(fleet) || fleet === env.product) return undefined;
  const from = await readEnvironment(stateDir, fleet);
  if (from?.cloud !== env.cloud || from.account !== env.account) return undefined;
  return (await readCicdJob(stateDir, fleet).catch(() => undefined))?.wake;
}
