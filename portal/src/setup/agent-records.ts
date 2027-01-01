// What Thanos and Tessa read and record in the portal on a factory (docs/thanos-environments.md section 2, "On a
// factory"). They have no access to the portal's folder there. The environment record and "Let Thanos create and deploy"
// are a fleet admin's, so they are only read here. Everything else is a result, checked before it is kept: it is about
// the product and environment in the address, holds only the fields its record has, and holds no secret.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChangeQueue } from '../data-folder-write.ts';
import { jobFile } from '../../../thanos/src/cicd-job.ts';
import { previewSettingsPath } from '../../../thanos/src/previews.ts';
import { clearRecords, deploymentPath, infraPath, isSlug, readDeployment, readEnvironment, readInfra, tessaSetupPath, writeJson, type EnvironmentRecord } from '../../../thanos/src/record.ts';
import type { TurnReleased } from '../../../thanos/src/results.ts';
import { findSecretKinds } from '../../../thanos/src/secrets.ts';
import { deploySetup, ensureEnvironment, sharedWake } from './shared-env.ts';
import type { ThanosSwitches } from './thanos-switch.ts';
import { parseDataFile } from '../kept-file.ts';

export interface Answer { status: number; body: Record<string, unknown> }

type Check = (v: unknown) => boolean;
const text = (max: number): Check => (v) => typeof v === 'string' && v.length <= max;
const time: Check = (v) => typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));
const oneOf = (...all: string[]): Check => (v) => typeof v === 'string' && all.includes(v);
const whole = (max: number): Check => (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;
const bool: Check = (v) => typeof v === 'boolean';
const list = (max: number, of: Check): Check => (v) => Array.isArray(v) && v.length <= max && v.every(of);
const optional = (of: Check): Check => (v) => v === undefined || of(v);
const shape = (fields: Record<string, Check>): Check => (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
  && Object.keys(v).every((k) => Object.hasOwn(fields, k)) && Object.entries(fields).every(([k, ok]) => ok((v as Record<string, unknown>)[k]));

const sha: Check = (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);
const pr = whole(999_999_999);
const cloud = oneOf('aws', 'gcp');
const names = text(200);
const webAddress: Check = (v) => v === null || (typeof v === 'string' && v.length <= 500 && URL.canParse(v) && /^https?:$/.test(new URL(v).protocol) && !new URL(v).username && !new URL(v).password);

const INFRA = shape({
  product: isSlug, environment: isSlug, cloud, stack: oneOf('database-website'),
  resources: list(500, shape({ kind: names, name: names, id: optional(text(500)) })), appliedAt: (v) => v === '' || time(v),
  status: optional(oneOf('applying', 'ready', 'failed', 'destroying', 'destroy-failed')), reason: optional(text(600)), startedAt: optional(time), refused: optional((v) => v === true), nothingMade: optional((v) => v === true),
  names: optional(shape({ prefix: names, runtimeAccount: names, connector: names })), deletable: optional((v) => v === true), domain: optional(names), firstTry: optional((v) => v === true),
});
const DEPLOYMENT = shape({
  product: isSlug, environment: isSlug, cloud, url: webAddress, sha, pr: optional(pr), deployedBy: oneOf('thanos'), via: oneOf('codebuild', 'cloud-build'),
  status: oneOf('deployed', 'failed'), reason: optional(text(2_000)), deployedAt: time,
  database: optional(shape({ engine: names, reachable: bool })), turn: optional(shape({ expiresAt: time })),
});
const TURN = shape({ id: names, phase: oneOf('deploying', 'testing', 'ended'), holder: shape({ pr: optional(pr), sha }), takenAt: time, expiresAt: time });
const PREVIEWS = shape({
  settings: optional(shape({ enabled: bool, max: whole(10), maxAgeHours: whole(168) })),
  previews: optional(list(10, shape({ pr, environment: isSlug, sha, createdAt: time, expiresAt: time }))),
});
const JOB = shape({
  product: isSlug, environment: isSlug, cloud, job: names, kind: oneOf('codebuild-project', 'cloud-build-trigger'), serviceIdentity: text(500),
  repo: optional(names), branch: optional(names), permissions: list(100, text(500)), createdAt: time, notes: optional(list(50, text(1_000))),
  githubApp: optional(shape({ appId: names, keySecret: text(500), installationId: optional(names) })), wake: optional(shape({ url: webAddress, agent: names, secret: text(500) })), buildJob: optional(names), buildIdentity: optional(text(500)), triggerRegion: optional(names), toolSha256: optional(text(64)),
});
const RELEASE = shape({ pr, sha });
const TESSA_SETUP = shape({ browser: oneOf('chromium'), installed: bool, launches: bool, version: optional(names), reason: optional(text(1_000)), checkedAt: time });

const no = (status: number, error: string, message: string): Answer => ({ status, body: { error, errors: [message] } });
const PREVIEW = /^pr-[1-9][0-9]{0,8}$/;

async function json<T>(file: string): Promise<T | undefined> {
  try { return parseDataFile(await readFile(file, 'utf8'), file) as T; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export class AgentRecords {
  private readonly stateDir: string;
  private readonly switches: Pick<ThanosSwitches, 'answerFor'> & Partial<Pick<ThanosSwitches, 'write'>>;
  private readonly fleetProduct: () => Promise<string | undefined>;
  private readonly changes = new ChangeQueue();
  private readonly repositoryOf: (product: string) => Promise<string | undefined>;
  /** `fleetProduct`: the fleet's test product, whose cloud the others use. */
  constructor(stateDir: string, switches: Pick<ThanosSwitches, 'answerFor'> & Partial<Pick<ThanosSwitches, 'write'>>, repositoryOf: (product: string) => Promise<string | undefined> = async () => undefined, fleetProduct: () => Promise<string | undefined> = async () => undefined) {
    this.stateDir = stateDir; this.switches = switches; this.repositoryOf = repositoryOf; this.fleetProduct = fleetProduct;
  }

  private file(product: string, kind: string, environment: string): string { return join(this.stateDir, 'environments', product, kind, `${environment}.json`); }

  /** `rest` is what follows the product in the address. The access table has already decided that this agent may ask. */
  async answer(method: string, product: string, rest: string[], body: () => Promise<unknown>): Promise<Answer> {
    if (!isSlug(product)) return no(404, 'product_not_found', 'no such product');
    const [kind, name, last] = rest;
    if (kind === 'environment') {
      const [s, fleet] = [await this.switches.answerFor(product), await this.fleetProduct()];
      // A product without a record of its own gets the fleet's cloud here, before anything is created with it. Asking again changes nothing.
      const at = await ensureEnvironment(this.stateDir, product, fleet, s);
      // What is answered here is the setting as it is now. The file is written again at each save and when the portal starts.
      if ('written' in at) await this.switches.write?.(product).catch((e: Error) => console.error(`Thanos's setting: ${e.message}`));
      const found = 'none' in at ? undefined : at.environment;
      const setup = await deploySetup(this.stateDir, product, fleet, s);
      const wake = found && await sharedWake(this.stateDir, found, fleet);
      // The id of the GitHub App a CI/CD job posts its deploys with, so Tessa believes no other.
      const app = (await json<{ githubApp?: { appId?: string } }>(jobFile(this.stateDir, product)))?.githubApp?.appId;
      // Where the product's CI jobs run (docs/agent-ci-jobs.md).
      const repository = await this.repositoryOf(product);
      return { status: 200, body: { product, environment: found ?? null, thanos: s.thanos, deploy: s.deploy, ...('none' in at ? { why: at.none } : {}), ...(setup ? { setup } : {}), ...(wake ? { wake } : {}), ...(app ? { deployApp: app } : {}), ...(repository ? { repository } : {}) } };
    }
    if (kind === 'results') return { status: 200, body: await this.results(product) };
    const env = await readEnvironment(this.stateDir, product);
    if (!env) return no(409, 'environment_not_recorded', `no environment is recorded for product ${product}`);
    if (name !== undefined && name !== env.environment && !PREVIEW.test(name)) return no(404, 'environment_not_found', `${product} has no such environment`);
    if (method === 'GET' && kind === 'deployments') {
      const d = await readDeployment(this.stateDir, product, name!);
      return d ? { status: 200, body: { deployment: d } } : no(404, 'deployment_not_found', `no deployment by Thanos is recorded for ${product}/${name}`);
    }
    if (method === 'DELETE' && kind === 'infrastructure') {
      await this.changes.run(() => clearRecords(this.stateDir, product, name!));
      return { status: 200, body: { cleared: true } };
    }
    const given = await body();
    return this.changes.run(() => this.keep(env, kind!, name, last, given));
  }

  async tessaSetup(given: unknown): Promise<Answer> {
    return this.changes.run(() => this.kept(TESSA_SETUP, given, tessaSetupPath(this.stateDir)));
  }

  private async kept(check: Check, given: unknown, file: string): Promise<Answer> {
    if (findSecretKinds(given).length) return no(400, 'secret_rejected', 'a secret-shaped value was refused; nothing was kept');
    if (!check(given)) return no(400, 'record_invalid', 'this is not a record the portal keeps here; nothing was kept');
    await writeJson(file, given);
    return { status: 200, body: { recorded: true } };
  }

  private async keep(env: EnvironmentRecord, kind: string, name: string | undefined, last: string | undefined, given: unknown): Promise<Answer> {
    const { product } = env;
    const g = given as Record<string, unknown>;
    const about = (check: Check, environment: string): Check => (v) => check(v) && g.product === product && g.environment === environment && g.cloud === env.cloud;
    if (kind === 'infrastructure') return this.kept(about(INFRA, name!), given, infraPath(this.stateDir, product, name!));
    if (kind === 'deployments') return this.kept(about(DEPLOYMENT, name!), given, deploymentPath(this.stateDir, product, name!));
    if (kind === 'cicd-job') return this.kept(about(JOB, env.environment), given, jobFile(this.stateDir, product));
    if (kind === 'turns' && last === 'release') {
      if (!RELEASE(given)) return no(400, 'record_invalid', 'say which pull request and commit is finished with: pr and sha');
      const d = await readDeployment(this.stateDir, product, name!);
      if (d?.pr !== g.pr || d?.sha !== g.sha) return { status: 200, body: { released: false, detail: 'not released: this version is not the one deployed there' } };
      const released: TurnReleased = { pr: g.pr as number, sha: g.sha as string, at: new Date().toISOString() };
      await writeJson(this.file(product, 'released', name!), released);
      return { status: 200, body: { released: true, detail: 'recorded that this version is finished with; Thanos frees the test environment when he next looks' } };
    }
    if (kind === 'turns') return this.kept(TURN, given, this.file(product, 'turns', name!));
    if (kind === 'previews') {
      if (findSecretKinds(given).length || !PREVIEWS(given)) return this.kept(PREVIEWS, given, '');
      if (g.settings !== undefined) await writeJson(previewSettingsPath(this.stateDir, product), g.settings);
      if (g.previews !== undefined) await writeJson(join(this.stateDir, 'environments', product, 'preview-list.json'), g.previews);
      return { status: 200, body: { recorded: true } };
    }
    return no(404, 'not_found', 'no such record');
  }

  private async results(product: string): Promise<Record<string, unknown>> {
    const each = async <T>(kind: string, read: (environment: string) => Promise<T | undefined>): Promise<Record<string, T>> => {
      let found: string[];
      try { found = await readdir(join(this.stateDir, 'environments', product, kind)); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
        throw e;
      }
      const out: Record<string, T> = {};
      for (const n of found.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((x) => isSlug(x))) {
        const r = await read(n);
        if (r) out[n] = r;
      }
      return out;
    };
    const settings = await json(previewSettingsPath(this.stateDir, product));
    const job = await json(jobFile(this.stateDir, product));
    return {
      product,
      infrastructure: await each('infra', (e) => readInfra(this.stateDir, product, e)),
      deployments: await each('deployments', (e) => readDeployment(this.stateDir, product, e)),
      released: await each('released', (e) => json<TurnReleased>(this.file(product, 'released', e))),
      ...(settings ? { previewSettings: settings } : {}), ...(job ? { cicdJob: job } : {}),
    };
  }
}
