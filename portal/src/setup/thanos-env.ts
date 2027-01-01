// Guided setup for Thanos's cloud credentials and per-product environment, and readiness for Thanos and
// Tessa from the real checks (docs/guided-setup.md "Thanos environment questions for a product",
// docs/thanos-environments.md section 7; #108, #111).
// Records hold names and a credential reference only. Secret-shaped values are refused, never repeated.

import { readFile } from 'node:fs/promises';
import {
  defaultStateDir, isSlug, readDeployment, readEnvironment, readInfra, environmentNeeds, infraMayExist, keepChoices, moveProblem, validateEnvironment, writeEnvironment,
  type EnvironmentRecord,
} from '../../../thanos/src/record.ts';
import { credentialRefFitsCloud, credentialRefValid } from '../../../thanos/src/credentials.ts';
import { findSecretKinds } from '../../../thanos/src/secrets.ts';
import { checkCredential, type CredentialCheck } from '../../../thanos/src/provision.ts';
import { tessaReadiness, thanosReadiness, type TessaSetupRecord } from '../../../thanos/src/readiness.ts';
import { tessaSetupPath } from '../../../thanos/src/record.ts';
import type { ReadinessItem } from './guided.ts';
import { environmentChanges, environmentOf, ownFromNow } from './shared-env.ts';
import { recordedProducts } from './thanos-switch.ts';

export const fleetStateDir = (env: NodeJS.ProcessEnv = process.env): string => defaultStateDir(env);

export interface ProductEnvironmentView {
  product: string;
  recorded: boolean;
  /** It is the fleet's: no fleet admin recorded one for this product, and recording one gives it its own. */
  shared?: true;
  environment?: { cloud: string; account: string; region: string; environment: string; credentialRef: string; allowedFrom?: string[]; protectData?: boolean; domain?: string; hostedZone?: string; projectNumber?: string };
  /** What still keeps Thanos from creating it, and the fields of this call that are missing. */
  needs?: string;
  missing?: Record<string, unknown>;
  infrastructureExists: boolean;
  deployment?: { status: string; url: string | null; sha: string; environment: string };
}

/** `fleet`: the fleet's test product, whose cloud a product without a record of its own uses. */
export async function productEnvironmentView(stateDir: string, product: string, fleet?: string): Promise<ProductEnvironmentView> {
  if (!isSlug(product)) return { product, recorded: false, infrastructureExists: false };
  const at = await environmentOf(stateDir, product, fleet);
  if ('none' in at) return { product, recorded: false, infrastructureExists: false };
  const env = at.environment;
  const infra = await readInfra(stateDir, product, env.environment);
  const dep = await readDeployment(stateDir, product, env.environment);
  const needs = environmentNeeds(env);
  return {
    product,
    recorded: !at.write,
    ...(at.shared ? { shared: true as const } : {}),
    environment: { cloud: env.cloud, account: env.account, region: env.region, environment: env.environment, credentialRef: env.credentialRef, ...(env.allowedFrom ? { allowedFrom: env.allowedFrom } : {}), ...(env.protectData !== undefined ? { protectData: env.protectData } : {}), ...(env.domain ? { domain: env.domain, hostedZone: env.hostedZone } : {}), ...(env.projectNumber ? { projectNumber: env.projectNumber } : {}) },
    ...(needs ? { needs: needs.text, missing: needs.fields } : {}),
    infrastructureExists: infraMayExist(infra),
    ...(dep ? { deployment: { status: dep.status, url: dep.url, sha: dep.sha, environment: dep.environment } } : {}),
  };
}

/** The number of a Google Cloud project, from another product recorded in it. It is asked for once in a project. */
async function knownProjectNumber(stateDir: string, project: string): Promise<string> {
  for (const other of await recordedProducts(stateDir)) {
    const env = await readEnvironment(stateDir, other).catch(() => undefined); // a damaged record of another product says nothing here
    if (env?.cloud === 'gcp' && env.account === project && env.projectNumber) return env.projectNumber;
  }
  return '';
}

export interface SaveResult {
  status: number;
  body: Record<string, unknown>;
}

/** Validate and write a product's environment record from guided setup answers. */
export async function saveProductEnvironment(stateDir: string, product: string, input: unknown): Promise<SaveResult> {
  if (!isSlug(product)) {
    return { status: 400, body: { error: 'environment_invalid', errors: ['The product id must be a lowercase slug of at most 41 characters, so Thanos can record an environment for it.'] } };
  }
  const raw = input && typeof input === 'object' ? input as Record<string, unknown> : {};
  const kinds = findSecretKinds(raw);
  if (kinds.length) {
    return { status: 400, body: { error: 'secret_rejected', errors: ['A secret-shaped value was refused. Record only where the credential is kept (a reference such as keymaster:thanos/<name>), never the credential itself. Nothing was saved.'] } };
  }
  const cloud = typeof raw.cloud === 'string' ? raw.cloud : '';
  if (cloud !== 'aws' && cloud !== 'gcp') {
    return { status: 400, body: { error: 'environment_invalid', errors: ['cloud must be aws or gcp'] } };
  }
  const pick = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string).trim() : '');
  const { record, errors } = validateEnvironment({
    product, cloud, account: pick('account'), region: pick('region'), environment: pick('environment'),
    credentialRef: pick('credentialRef'), stack: 'database-website', allowedFrom: raw.allowedFrom, protectData: raw.protectData,
    domain: pick('domain'), hostedZone: pick('hostedZone'),
    projectNumber: cloud === 'gcp' ? pick('projectNumber') || await knownProjectNumber(stateDir, pick('account')) : pick('projectNumber'),
  });
  if (!record) {
    // Validation messages name fields and accepted forms, never the refused value; still, drop anything secret-shaped.
    // A reference for the other cloud is named in Thanos's message; say the accepted forms instead, without the value.
    const safe = errors.map((e) => (/^credentialRef \S+ is not a \w+ credential reference$/.test(e)
      ? `The credential reference is not one for this cloud. Accepted forms: ${cloud === 'aws' ? 'keymaster:thanos/<name>, aws-profile:<profile>, env:<PREFIX>, aws-default' : 'keymaster:thanos/<name>, gcp-account:<account>, env:<PREFIX>, gcp-default'}.`
      : e)).map((e) => (findSecretKinds(e).length ? 'an answer was refused because it looks like a secret' : e));
    return { status: 400, body: { error: 'environment_invalid', errors: safe } };
  }
  if (!credentialRefValid(record.credentialRef) || !credentialRefFitsCloud(record.cloud, record.credentialRef)) {
    return { status: 400, body: { error: 'environment_invalid', errors: ['credentialRef is not a credential reference for this cloud'] } };
  }
  return environmentChanges.run(async () => {
    const stays = await moveProblem(stateDir, record);
    if (stays) return { status: 409, body: { error: 'infrastructure_exists', errors: [stays] } };
    let kept: EnvironmentRecord;
    try { kept = await keepChoices(stateDir, record); } catch (e) { if (e instanceof DamagedFileError) throw e; return { status: 409, body: { error: 'infrastructure_exists', errors: [(e as Error).message] } }; }
    await ownFromNow(stateDir, product);
    await writeEnvironment(stateDir, kept);
    return { status: 200, body: { saved: await productEnvironmentView(stateDir, product) } };
  });
}

export interface ProductReadiness {
  product: string;
  thanos: { state: string; stateLabel: string; detail: string; cloudReport?: ReadinessItem['cloudReport'] };
  tessaEnvironment: string;
}

const WORST: Record<string, number> = { ready: 0, 'not-checked': 1, 'not-reachable': 2, 'not-configured': 3 };

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

export async function thanosAndTessaReadiness(
  stateDir: string,
  products: string[],
  checker?: (env: EnvironmentRecord) => Promise<CredentialCheck>,
): Promise<{ thanos: ReadinessItem; tessa: ReadinessItem; products: ProductReadiness[] }> {
  const perProduct: ProductReadiness[] = [];
  for (const product of products) {
    if (!isSlug(product)) {
      perProduct.push({
        product,
        thanos: { state: 'not-configured', stateLabel: 'Not configured', detail: `Not configured: the product id ${product} is longer than Thanos's environment records allow (41 characters), so no environment can be recorded for it.` },
        tessaEnvironment: '',
      });
      continue;
    }
    let t;
    try {
      t = await withTimeout(
        thanosReadiness(stateDir, product, checker, { portal: true }),
        45_000,
        { id: 'thanos' as const, label: '', state: 'not-checked' as const, stateLabel: 'Not checked', detail: 'Not checked: the credential check did not finish in time.' },
      );
    } catch (e) {
      t = { state: 'not-checked', stateLabel: 'Not checked', detail: `Not checked: the environment record could not be read (${(e as Error).message}).` };
    }
    let tessaEnv = '';
    try {
      const tr = await tessaReadiness(stateDir, product);
      const m = /( No environment is recorded for product .*| Test environment for .*| The last deploy of the test environment .*| No test environment deployed by Thanos is recorded for .*)$/.exec(tr.detail);
      tessaEnv = m ? m[1]!.trim() : '';
    } catch { tessaEnv = ''; }
    perProduct.push({ product, thanos: { state: t.state, stateLabel: t.stateLabel, detail: t.detail, ...('cloudReport' in t && t.cloudReport ? { cloudReport: t.cloudReport } : {}) }, tessaEnvironment: tessaEnv });
  }

  let thanos: ReadinessItem;
  const thanosBase = { id: 'thanos', label: 'Thanos cloud credentials and environment', gap: 'GA gap: Thanos infrastructure creation' };
  if (!products.length) {
    const recorded = await recordedProducts(stateDir);
    thanos = {
      ...thanosBase, state: 'not-configured',
      detail: 'Not configured: no product is registered in the portal yet, so no product environment can be checked.'
        + (recorded.length ? ` Environments recorded outside the portal for: ${recorded.join(', ')}.` : ''),
    };
  } else {
    const worst = perProduct.reduce((w, p) => ((WORST[p.thanos.state] ?? 1) > (WORST[w] ?? 1) ? p.thanos.state : w), 'ready');
    // Name the product, then keep its own state ("Ready: ..."), so a product whose check could not run is not
    // read as having the item's overall state.
    const lines = perProduct.map((p) => `${p.product}: ${p.thanos.detail}`).join(' ');
    const label = worst === 'ready' ? 'Ready' : worst === 'not-reachable' ? 'Not reachable' : worst === 'not-configured' ? 'Not configured' : 'Not checked';
    thanos = { ...thanosBase, state: worst as ReadinessItem['state'], detail: `${label}: ${lines}` };
  }

  let tessa: ReadinessItem;
  const tessaBase = { id: 'tessa', label: 'Tessa Playwright and test infrastructure', gap: 'GA gap: Tessa testing skills and infrastructure' };
  let setup: TessaSetupRecord | undefined;
  let unreadable = false;
  try {
    setup = JSON.parse(await readFile(tessaSetupPath(stateDir), 'utf8')) as TessaSetupRecord;
  } catch (e) {
    setup = undefined;
    unreadable = (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const envTexts = perProduct.map((p) => p.tessaEnvironment).filter(Boolean).join(' ');
  if (unreadable || (setup && typeof setup !== 'object')) {
    tessa = { ...tessaBase, state: 'not-checked', detail: "Not checked: Tessa's recorded setup state could not be read." + (envTexts ? ' ' + envTexts : '') };
  } else {
    const tr = await tessaReadiness(stateDir);
    tessa = { ...tessaBase, state: tr.state as ReadinessItem['state'], detail: tr.detail + (envTexts ? ' ' + envTexts : '') };
  }
  return { thanos, tessa, products: perProduct };
}

/** The fleet's test product (docs/guided-setup.md, "The fleet's test product"). Fixed id, one per fleet. */
import { FLEET_TEST_PRODUCT_ID } from '../registry/product.ts';
import { DamagedFileError } from '../kept-file.ts';
export { FLEET_TEST_PRODUCT_ID };
export const FLEET_TEST_PRODUCT_NAME = 'Fleet test product';

/** Cloud, region and environment from the saved guidelines, when all three are set. Thanos's account and credential
 * reference are not in the guidelines, so they are never filled in here. */
export interface CloudPrefill { cloud: 'aws' | 'gcp'; region: string; environment: string }

export function cloudPrefill(cloud: { target?: string; region?: string; environment?: string } | undefined): CloudPrefill | null {
  const target = cloud?.target ?? '';
  if (target !== 'aws' && target !== 'gcp') return null;
  const region = (cloud?.region ?? '').trim();
  const environment = (cloud?.environment ?? '').trim();
  return region && environment ? { cloud: target, region, environment } : null;
}

/**
 * Thanos and Tessa readiness checked against the fleet's test product, not the product teams' products. With no
 * test product, the Thanos item says it has not been created yet. The detail names it as the fleet's test product.
 */
export async function fleetTestProductReadiness(
  stateDir: string,
  testProduct: string | null,
  prefill: CloudPrefill | null,
  checker?: (env: EnvironmentRecord) => Promise<CredentialCheck>,
): Promise<{ thanos: ReadinessItem; tessa: ReadinessItem }> {
  const named = `the fleet's test product ${testProduct ?? ''}`.trim();
  if (!testProduct) {
    const base = await thanosAndTessaReadiness(stateDir, [], checker);
    const recorded = await recordedProducts(stateDir);
    return {
      thanos: {
        ...base.thanos, state: 'not-configured',
        detail: "Not configured: the fleet's test product has not been created yet. Create it from the saved new-product guidelines."
          + (recorded.length ? ` Environments recorded outside the portal for: ${recorded.join(', ')}.` : ''),
      },
      tessa: { ...base.tessa, detail: `${base.tessa.detail} The fleet's test product has not been created yet, so no test environment can be checked.` },
    };
  }
  const base = await thanosAndTessaReadiness(stateDir, [testProduct], checker);
  const one = base.products[0];
  let thanos: ReadinessItem;
  const env = isSlug(testProduct) ? await readEnvironment(stateDir, testProduct).catch(() => undefined) : undefined;
  if (isSlug(testProduct) && one && one.thanos.state === 'not-configured' && !env) {
    const fromGuidelines = prefill
      ? ` Its cloud, region and environment come from the saved guidelines (${prefill.cloud} / ${prefill.region} / ${prefill.environment}).`
      : ' The saved guidelines have no complete cloud, region and environment, so answer those too.';
    thanos = {
      ...base.thanos, state: 'not-configured',
      detail: `Not configured: ${named} has no environment recorded yet: answer its cloud account and credential reference.${fromGuidelines}`,
    };
  } else {
    const label = base.thanos.detail.slice(0, base.thanos.detail.indexOf(':'));
    thanos = { ...base.thanos, ...(one?.thanos.cloudReport ? { cloudReport: one.thanos.cloudReport } : {}), detail: `${label}: ${named}: ${one ? one.thanos.detail : base.thanos.detail}` };
  }
  const tessaEnv = one?.tessaEnvironment ?? '';
  const tessaDetail = tessaEnv ? base.tessa.detail.slice(0, base.tessa.detail.length - tessaEnv.length).trimEnd() : base.tessa.detail;
  const renamed = tessaEnv
    .replace(`for product ${testProduct}`, `for ${named}`)
    .replace(`for ${testProduct}`, `for ${named}`);
  return { thanos, tessa: { ...base.tessa, detail: renamed ? `${tessaDetail} ${renamed}` : tessaDetail } };
}
