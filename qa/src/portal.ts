// Tessa on a factory (docs/thanos-environments.md section 6): the Product Portal keeps the environment and deployment
// records there. She reads them for each run, says when she has finished with a version, and records her browser setup.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callPortal, PortalCallError, type PortalCallOptions } from '../../access/factory-addon.ts';
import { portalEnvironment, portalPath } from '../../thanos/src/portal-state.ts';
import type { TurnRelease } from './thanos.ts';

const SLUG = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** A folder with the records of this one run, as the portal has them now. Throws when the portal cannot be asked. */
export async function readFromPortal(product: string, environment: string | undefined, opts: PortalCallOptions = {}): Promise<{ stateDir: string; deployApp?: string; done: () => void }> {
  const now = await portalEnvironment(product, opts);
  const stateDir = mkdtempSync(join(tmpdir(), 'tessa-state-'));
  const folder = join(stateDir, 'environments', product, 'deployments');
  mkdirSync(folder, { recursive: true });
  if (now.environment) {
    writeFileSync(join(stateDir, 'environments', `${product}.json`), JSON.stringify(now.environment));
    const name = environment ?? now.environment.environment;
    if (SLUG.test(name)) {
      try {
        const { deployment } = await callPortal<{ deployment: unknown }>('GET', portalPath(product, `deployments/${name}`), undefined, opts);
        writeFileSync(join(folder, `${name}.json`), JSON.stringify(deployment));
      } catch (e) {
        // Nothing deployed there: the run says so itself.
        if (!(e instanceof PortalCallError && ['deployment_not_found', 'environment_not_found'].includes(e.code))) throw e;
      }
    }
  }
  return { stateDir, deployApp: now.deployApp, done: () => rmSync(stateDir, { recursive: true, force: true }) };
}

export async function releaseInPortal(product: string, environment: string, pr: number, sha: string, opts: PortalCallOptions = {}): Promise<TurnRelease> {
  try {
    const r = await callPortal<{ released?: unknown; detail?: unknown }>('POST', portalPath(product, `turns/${environment}/release`), { pr, sha }, opts);
    return { released: r.released === true, detail: String(r.detail ?? '') };
  } catch (e) { return { released: false, detail: `the turn was not released: ${(e as Error).message}` }; }
}
