// Thanos's state on a factory (docs/thanos-environments.md section 2, "On a factory"). The Product Portal keeps the
// records there. A command reads them from the portal, every time, into a working copy, and writes its results back.
// What a fleet admin decides (the environment and "Let Thanos create and deploy") is only read.

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callPortal, PortalCallError, type PortalCallOptions } from '../../access/factory-addon.ts';
import { jobFile, type CicdJobRecord } from './cicd-job.ts';
import { previewSettingsPath, type PreviewSettings } from './previews.ts';
import { assertProductSlug, deploymentPath, environmentPath, infraPath, isSlug, writeJson, type DeploymentRecord, type EnvironmentRecord, type InfraRecord } from './record.ts';
import { setSink, type ResultsSink, type TurnReleased } from './results.ts';
import { ThanosOff, switchPath, type ThanosSwitch } from './switch.ts';

export interface PortalEnvironment { product: string; environment: EnvironmentRecord | null; thanos: ThanosSwitch['thanos']; deploy: boolean; /** The id of the GitHub App a CI/CD job posts its deploys with. */ deployApp?: string }
export interface PortalResults {
  infrastructure: Record<string, InfraRecord>;
  deployments: Record<string, DeploymentRecord>;
  released: Record<string, TurnReleased>;
  previewSettings?: PreviewSettings;
  cicdJob?: CicdJobRecord;
}

export const portalPath = (product: string, rest: string) => `/api/agent/products/${encodeURIComponent(product)}/${rest}`;

/** The environment record and whether Thanos may create and deploy, as the portal has them now. */
export async function portalEnvironment(product: string, opts: PortalCallOptions = {}): Promise<PortalEnvironment> {
  assertProductSlug(product);
  const r = await callPortal<Partial<PortalEnvironment>>('GET', portalPath(product, 'environment'), undefined, opts);
  if (r.product !== product || r.environment === undefined || (r.environment && r.environment.product !== product)) throw new PortalCallError(0, 'answer_unreadable', 'the Product Portal gave an answer that cannot be used');
  return { product, environment: r.environment, thanos: r.thanos ?? 'unreadable', deploy: r.deploy === true, ...(typeof r.deployApp === 'string' ? { deployApp: r.deployApp } : {}) };
}

const off = (e: unknown) => new ThanosOff(`refused, and nothing was changed: the Product Portal could not be asked about this product, so Thanos does not go on. ${(e as Error).message}`);

/** A working copy of what the portal holds for a product. Every record written to it is written back to the portal. */
export async function openPortalState(product: string | undefined, opts: PortalCallOptions = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'thanos-state-'));
  if (product === undefined) return dir;
  let now: PortalEnvironment;
  let results: PortalResults;
  try {
    now = await portalEnvironment(product, opts);
    results = await callPortal<PortalResults & Record<string, unknown>>('GET', portalPath(product, 'results'), undefined, opts);
  } catch (e) { throw off(e); }
  const saveSwitch = (p: PortalEnvironment) => writeJson(switchPath(dir, product), { product, thanos: p.thanos, deploy: p.deploy });
  if (now.environment) await writeJson(environmentPath(dir, product), now.environment);
  await saveSwitch(now);
  for (const [name, r] of Object.entries(results.infrastructure ?? {})) if (isSlug(name)) await writeJson(infraPath(dir, product, name), r);
  for (const [name, r] of Object.entries(results.deployments ?? {})) if (isSlug(name)) await writeJson(deploymentPath(dir, product, name), r);
  if (results.previewSettings) await writeJson(previewSettingsPath(dir, product), results.previewSettings);
  if (results.cicdJob) await writeJson(jobFile(dir, product), results.cicdJob);

  const send = async (method: 'PUT' | 'DELETE', of: string, rest: string, body: unknown, what: string) => {
    try { await callPortal(method, portalPath(of, rest), body, opts); } catch (e) {
      throw new Error(`${what} could not be written to the Product Portal: ${(e as Error).message}. Run the command again when it answers.`);
    }
  };
  const sink: ResultsSink = {
    infra: (r) => send('PUT', r.product, `infrastructure/${r.environment}`, r, `the state of the infrastructure (${r.status ?? 'ready'})`),
    deployment: (r) => send('PUT', r.product, `deployments/${r.environment}`, r, `the deployment record (${r.status})`),
    cleared: (p, environment) => send('DELETE', p, `infrastructure/${environment}`, undefined, 'that the infrastructure is gone'),
    previews: (p, change) => send('PUT', p, 'previews', change, 'the previews'),
    job: (r) => send('PUT', r.product, 'cicd-job', r, 'the CI/CD job'),
    turn: (p, environment, turn) => send('PUT', p, `turns/${environment}`, turn, 'the turn'),
    released: async (p, environment) => (await callPortal<PortalResults & Record<string, unknown>>('GET', portalPath(p, 'results'), undefined, opts)).released?.[environment],
    refreshSwitch: async (p) => { try { await saveSwitch(await portalEnvironment(p, opts)); } catch (e) { throw off(e); } },
  };
  setSink(dir, sink);
  return dir;
}
