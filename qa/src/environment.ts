// Tessa tests the test environment Thanos deployed (docs/thanos-environments.md section 6).
// Reads the deployment record, refuses to pass when no matching environment exists, then runs Playwright
// browser checks and an integration check against the database-backed app.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onFactory } from '../../access/factory-addon.ts';
import { checkTarget, bareHost } from './allowlist.ts';
import { launchGuardedBrowser } from './guard.ts';
import { deployStatus } from './github.ts';
import { refreshDeployment, releaseTurn, THANOS_CLI, type TurnRelease } from './thanos.ts';
import { guardedGet, resolveHost, type NetworkPolicy } from './network.ts';
import { readFromPortal, releaseInPortal } from './portal.ts';
import { runBrowserChecks } from './runner.ts';
import { criterionText, parseStory } from './story.ts';
import { assembleQaResult, COMBINED_COMMENT_MARKER, type QaCriterion, type QaResult } from './assemble.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, DEFAULT_RUN_TIMEOUT_SECONDS } from './types.ts';
import { assertNoSecrets } from './secrets.ts';
import type { QaBrowserResult } from './types.ts';

export interface DeploymentRecord {
  product: string;
  environment: string;
  cloud: string;
  url: string | null;
  sha: string;
  pr?: number;
  deployedBy: string;
  via: string;
  status: 'deployed' | 'failed';
  reason?: string;
  deployedAt: string;
  database?: { engine: string; reachable: boolean };
}

export interface EnvironmentRecord { product: string; environment: string; cloud: string }

export interface EnvironmentRunInput {
  /** Where the records are. On a factory they are read from the Product Portal instead, for each run. */
  stateDir: string;
  /** The caller read the records just now and releases the turn itself (agent-job.ts), so Thanos is not asked again. */
  recordsGiven?: boolean;
  product: string;
  /** Environment name; default: the one recorded for the product. */
  environment?: string;
  storyMarkdown: string;
  story: number;
  repo: string;
  pr: number;
  head_sha: string;
  artifact_dir: string;
  /** Integration check paths. Defaults suit a database-backed website with a JSON list API. */
  health_path?: string;
  api_path?: string;
  /** Allow a private address for the environment. A local-cloud environment on loopback is allowed without it. */
  allow_private_network?: boolean;
  production?: boolean;
  /** Hands the result on (writes, prints, posts). The turn in the environment is released after it, or if it fails. */
  post?: (output: EnvironmentRunOutput) => Promise<void> | void;
  /** The Thanos command line; a test gives a stand-in. */
  thanos_cli?: string;
}

export interface IntegrationCheck {
  result: 'pass' | 'fail';
  evidence: string[];
}

export interface EnvironmentRunOutput {
  result: QaResult;
  environment: { product: string; environment?: string; url?: string; sha?: string; status: string; reason?: string };
  browser?: QaBrowserResult;
  integration?: IntegrationCheck;
  comment: string;
  /** Set after the run: what Thanos answered when asked to release the turn. */
  turn?: TurnRelease;
}

function readJson<T>(file: string): T | undefined {
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** Why Tessa cannot test this head, or undefined when the recorded environment is the deployed head. */
export function environmentProblem(stateDir: string, product: string, headSha: string, environment?: string): { reason?: string; env?: EnvironmentRecord; dep?: DeploymentRecord } {
  const slug = /^[a-z0-9][a-z0-9-]{0,40}$/;
  if (!slug.test(product)) return { reason: `product ${JSON.stringify(product).slice(0, 60)} is not a lowercase product id` };
  if (environment !== undefined && !slug.test(environment)) return { reason: `environment ${JSON.stringify(environment).slice(0, 60)} is not a lowercase slug` };
  const env = readJson<EnvironmentRecord>(join(stateDir, 'environments', `${product}.json`));
  if (!env) return { reason: `no test environment is recorded for product ${product}` };
  if (!slug.test(env.environment)) return { reason: `the environment recorded for product ${product} is not a lowercase slug`, env };
  const name = environment ?? env.environment;
  const dep = readJson<DeploymentRecord>(join(stateDir, 'environments', product, 'deployments', `${name}.json`));
  if (!dep) return { reason: `no deployment by Thanos is recorded for ${product}/${name}`, env };
  if (dep.status !== 'deployed' || !dep.url) return { reason: `the last deploy of ${product}/${name} failed: ${dep.reason ?? 'no reason recorded'}`, env, dep };
  if (dep.sha !== headSha) return { reason: `the test environment ${product}/${name} runs ${dep.sha}, not the pull request head ${headSha}`, env, dep };
  return { env, dep };
}

async function getJson(url: string, policy: NetworkPolicy): Promise<{ status: number; body: unknown }> {
  const r = await guardedGet(url, policy);
  let body: unknown;
  try { body = JSON.parse(r.body); } catch { body = undefined; }
  return { status: r.status, body };
}

/** The same rule as a browser run (process/qa-browser.md, "Safety"): why none of these URLs may be requested. */
async function refusal(urls: string[], policy: NetworkPolicy, production: boolean | undefined): Promise<string | undefined> {
  for (const u of urls) {
    const allow = checkTarget(u, 'non-prod', policy.allowed_hosts, { production });
    if (!allow.ok) return allow.reason;
    const resolved = await resolveHost(allow.url!.hostname, policy);
    if (!resolved.ok && !resolved.reason.endsWith('does not resolve')) return resolved.reason;
  }
  return undefined;
}

function countRecords(body: unknown): number | undefined {
  if (Array.isArray(body)) return body.length;
  if (body && typeof body === 'object') {
    for (const v of Object.values(body)) if (Array.isArray(v)) return v.length;
  }
  return undefined;
}

/**
 * Integration check against the database-backed app: health reports the database reachable, and a record
 * written through the UI in a browser is read back through the API afterwards.
 */
export async function integrationCheck(
  url: string,
  opts: { health_path?: string; api_path?: string; allowed_hosts?: string[]; allow_private_network?: boolean; production?: boolean } = {},
): Promise<IntegrationCheck> {
  const evidence: string[] = [];
  let ok = true;
  const policy: NetworkPolicy = { allowed_hosts: opts.allowed_hosts ?? [], allow_private_network: opts.allow_private_network };
  const healthUrl = new URL(opts.health_path ?? '/health', url).toString();
  const api = new URL(opts.api_path ?? '/api/notes', url).toString();
  // Checked before anything is requested, because this check writes a record to the target.
  const refused = await refusal([url, healthUrl, api], policy, opts.production);
  if (refused) return { result: 'fail', evidence: [`refused, nothing was requested or written: ${refused}`] };
  const health = await getJson(healthUrl, policy).catch((e) => ({ status: 0, body: { error: (e as Error).message } }));
  const hb = (health.body ?? {}) as Record<string, unknown>;
  if (health.status === 200 && hb.database === 'reachable') evidence.push('health reports the database reachable');
  else { ok = false; evidence.push(`health did not report the database reachable (HTTP ${health.status}${hb.database ? ', database ' + String(hb.database) : ''})`); }

  const before = countRecords((await getJson(api, policy).catch(() => ({ status: 0, body: undefined }))).body);
  const marker = `tessa-integration-${Date.now()}`;
  const guarded = await launchGuardedBrowser(policy);
  try {
    const page = await guarded.browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    const input = page.locator('form input[name="text"], form input[type="text"], form textarea').first();
    await input.fill(marker, { timeout: 10_000 });
    await Promise.all([
      page.waitForLoadState('domcontentloaded'),
      page.locator('form button[type="submit"], form button:not([type]), form input[type="submit"]').first().click({ timeout: 10_000 }),
    ]);
    await page.waitForTimeout(500);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
    const seen = await page.getByText(marker).count();
    if (seen > 0) evidence.push('a record added through the UI is still shown after reloading the page');
    else { ok = false; evidence.push('a record added through the UI was not shown after reloading the page'); }
  } catch (e) {
    ok = false;
    evidence.push(`could not add a record through the UI: ${(e as Error).message.split('\n')[0]}`);
  } finally {
    await guarded.close();
  }
  for (const line of guarded.refused.slice(0, 5)) evidence.push(line);
  const afterBody = (await getJson(api, policy).catch(() => ({ status: 0, body: undefined }))).body;
  const after = countRecords(afterBody);
  const inApi = JSON.stringify(afterBody ?? '').includes(marker);
  if (inApi && (before === undefined || after === undefined || after > before)) evidence.push(`the record is read back from the API (${before ?? '?'} before, ${after ?? '?'} after)`);
  else { ok = false; evidence.push('the record added through the UI was not read back from the API'); }
  return { result: ok ? 'pass' : 'fail', evidence };
}

function failAll(input: EnvironmentRunInput, reason: string): QaResult {
  const story = parseStory(input.storyMarkdown);
  return {
    schema: 'qa-result', story: input.story, repo: input.repo, pr: input.pr, head_sha: input.head_sha, overall: 'fail',
    criteria: story.acceptance_criteria.map((ac) => ({ id: ac.id, criterion: criterionText(ac).slice(0, 500), result: 'fail', evidence: [{ kind: 'other', summary: `Not tested: ${reason}`.slice(0, 500) }] })),
  };
}

/** A version keeps the environment this long for its tests (thanos/src/turns.ts), so an older deploy may be gone. */
const TURN_MS = 60 * 60_000;

/**
 * A CI/CD job cannot reach the portal, so the portal may not know its deploy yet. Its commit status says where this
 * exact commit runs; it is used only while the version still has its turn. The run then checks the running build as usual.
 */
async function deployedByJob(input: EnvironmentRunInput, stateDir: string, env: EnvironmentRecord, appId: string, recorded?: DeploymentRecord): Promise<void> {
  const name = input.environment ?? env.environment;
  const s = await deployStatus(input.repo, input.pr, input.head_sha, name, appId);
  if (!s || !(Date.now() - Date.parse(s.at) < TURN_MS)) return;
  // The portal knows of a later deploy, so this version is not there any more.
  if (recorded && !(Date.parse(recorded.deployedAt) < Date.parse(s.at))) return;
  const record: DeploymentRecord = { product: input.product, environment: name, cloud: env.cloud, url: s.url, sha: input.head_sha, pr: input.pr, deployedBy: 'thanos', via: 'commit-status', status: 'deployed', deployedAt: s.at };
  writeFileSync(join(stateDir, 'environments', input.product, 'deployments', `${name}.json`), JSON.stringify(record));
}

/** On a factory. The portal is asked every time; when it cannot be, nothing is tested and the result says why. */
async function runFromPortal(input: EnvironmentRunInput): Promise<EnvironmentRunOutput> {
  let records: Awaited<ReturnType<typeof readFromPortal>>;
  try { records = await readFromPortal(input.product, input.environment); } catch (e) {
    const reason = `the test environment could not be read from the Product Portal: ${(e as Error).message}`;
    const result = failAll(input, reason);
    const output: EnvironmentRunOutput = { result, environment: { product: input.product, environment: input.environment, status: 'not-tested', reason }, comment: renderEnvironmentComment(result, input.product, input.environment, undefined, reason) };
    await input.post?.(output);
    return output;
  }
  const here = { ...input, stateDir: records.stateDir };
  const known = environmentProblem(here.stateDir, input.product, input.head_sha, input.environment);
  const env = known.env;
  if (env && known.reason && records.deployApp) await deployedByJob(input, here.stateDir, env, records.deployApp, known.dep);
  let output: EnvironmentRunOutput | undefined;
  try {
    output = await testEnvironment(here, undefined);
    await input.post?.(output);
  } finally {
    records.done();
    if (env) {
      const turn = await releaseInPortal(input.product, input.environment ?? env.environment, input.pr, input.head_sha);
      if (output) output.turn = turn;
      if (!turn.released) console.error(`test environment turn: ${turn.detail}`);
    }
  }
  return output;
}

export async function runTessaOnEnvironment(input: EnvironmentRunInput): Promise<EnvironmentRunOutput> {
  mkdirSync(input.artifact_dir, { recursive: true });
  if (onFactory()) return runFromPortal(input);
  const cli = input.thanos_cli ?? THANOS_CLI;
  // Thanos is asked only about a product he has a record of.
  const known = !input.recordsGiven && environmentProblem(input.stateDir, input.product, input.head_sha, input.environment).env !== undefined;
  let output: EnvironmentRunOutput | undefined;
  try {
    const stale = known ? await refreshDeployment(cli, input.stateDir, input.product) : undefined;
    output = await testEnvironment(input, stale);
    await input.post?.(output);
  } finally {
    // Also when the checks failed or threw: otherwise the environment stays held until the turn expires.
    if (known) {
      const turn = await releaseTurn(cli, input.stateDir, input.product, input.pr, input.head_sha);
      if (output) output.turn = turn;
      if (!turn.released) console.error(`test environment turn: ${turn.detail}`);
    }
  }
  return output;
}

/** `stale` says why the deployment record could not be refreshed; the record on this machine is then used. */
async function testEnvironment(input: EnvironmentRunInput, stale: string | undefined): Promise<EnvironmentRunOutput> {
  const problem = environmentProblem(input.stateDir, input.product, input.head_sha, input.environment);
  const envName = input.environment ?? problem.env?.environment;
  if (problem.reason) {
    const reason = stale ? `${problem.reason} (the record could not be refreshed: ${stale})` : problem.reason;
    const result = failAll(input, reason);
    assertNoSecrets(result);
    return { result, environment: { product: input.product, environment: envName, url: problem.dep?.url ?? undefined, sha: problem.dep?.sha, status: 'not-tested', reason }, comment: renderEnvironmentComment(result, input.product, envName, problem.dep?.url ?? undefined, reason) };
  }
  const dep = problem.dep!;
  const url = dep.url!;
  const host = URL.canParse(url) ? bareHost(new URL(url).hostname) : '';
  // The local cloud fake deploys to loopback on this machine; anything else needs the explicit setting.
  const loopback = host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  const policy: NetworkPolicy = { allowed_hosts: [host], allow_private_network: input.allow_private_network === true || (problem.env!.cloud === 'local' && loopback) };
  // A fleet admin recorded this environment for the product, so its address is accepted whatever its name says. Another
  // environment, such as a preview, keeps the rule for names. A run that states production: true is refused either way.
  const recorded = envName === problem.env!.environment;
  const production = input.production ?? (recorded ? false : /^prod(uction)?$/.test(envName!) ? true : undefined);
  const healthUrl = URL.canParse(url) ? new URL(input.health_path ?? '/health', url).toString() : url;
  const refused = await refusal([url, healthUrl], policy, production);
  if (refused) {
    const reason = `the test environment address is refused: ${refused}`;
    const result = failAll(input, reason);
    return { result, environment: { product: input.product, environment: envName, url, sha: dep.sha, status: 'not-tested', reason }, comment: renderEnvironmentComment(result, input.product, envName, url, reason) };
  }
  // The record can be stale: check the commit the running build reports, when it reports one.
  const health = await getJson(healthUrl, policy).catch(() => ({ status: 0, body: undefined }));
  const runningSha = (health.body as Record<string, unknown> | undefined)?.sha;
  if (typeof runningSha === 'string' && /^[0-9a-f]{40}$/.test(runningSha) && runningSha !== input.head_sha) {
    const reason = `the running build reports commit ${runningSha}, not the pull request head ${input.head_sha} (the deployment record says ${dep.sha})`;
    const result = failAll(input, reason);
    return { result, environment: { product: input.product, environment: envName, url, sha: dep.sha, status: 'not-tested', reason }, comment: renderEnvironmentComment(result, input.product, envName, url, reason) };
  }
  const reachable = await guardedGet(url, policy).then((r) => r.status < 500).catch(() => false);
  if (!reachable) {
    const reason = `the test environment ${url} does not answer`;
    const result = failAll(input, reason);
    return { result, environment: { product: input.product, environment: envName, url, sha: dep.sha, status: 'not-tested', reason }, comment: renderEnvironmentComment(result, input.product, envName, url, reason) };
  }
  const browser = await runBrowserChecks({
    repo: input.repo, pr: input.pr, head_sha: input.head_sha, storyMarkdown: input.storyMarkdown,
    target_url: url, target_kind: 'non-prod', ...policy, production, artifact_dir: join(input.artifact_dir, 'browser'),
    check_timeout_seconds: DEFAULT_CHECK_TIMEOUT_SECONDS, run_timeout_seconds: DEFAULT_RUN_TIMEOUT_SECONDS,
  });
  const story = parseStory(input.storyMarkdown);
  const base = assembleQaResult({ story: input.story, repo: input.repo, pr: input.pr, head_sha: input.head_sha, criteria: story.acceptance_criteria, browser,
    load: { target_url: url, verdict: 'blocked', runs: [] } });
  const integration = await integrationCheck(url, { health_path: input.health_path, api_path: input.api_path, ...policy, production });
  const integrationCriterion: QaCriterion = {
    id: 'INT-DB',
    criterion: 'Integration: the deployed build is connected to its database, and data written through the UI is stored and read back',
    result: integration.result,
    evidence: integration.evidence.map((e) => ({ kind: 'smoke' as const, summary: e.slice(0, 500) })),
  };
  const criteria = [...base.criteria, integrationCriterion];
  const result: QaResult = { ...base, criteria, overall: criteria.every((c) => c.result === 'pass') ? 'pass' : 'fail' };
  assertNoSecrets(result);
  return {
    result, browser, integration,
    environment: { product: input.product, environment: envName, url, sha: dep.sha, status: 'tested' },
    comment: renderEnvironmentComment(result, input.product, envName, url),
  };
}

export function renderEnvironmentComment(result: QaResult, product: string, environment: string | undefined, url: string | undefined, reason?: string): string {
  const lines = [
    // A deploy job that waits for this environment looks for this line (thanos/src/pr-post.ts, testedSince). A version that
    // was not tested may still be on its way there, so its result does not free anything.
    ...(reason ? [] : [`<!-- ${COMBINED_COMMENT_MARKER} ${result.head_sha} -->`]),
    `### Tessa QA on the Thanos-deployed test environment: **${result.overall}**`,
    '',
    `- Product: ${product}${environment ? ', environment ' + environment : ''}`,
    `- Test environment: ${url ?? 'none recorded'}`,
    `- Head SHA: ${result.head_sha}`,
  ];
  if (reason) lines.push(`- Not tested: ${reason}`);
  lines.push('', '| Criterion | Result | Evidence |', '|---|---|---|');
  for (const c of result.criteria) lines.push(`| ${c.id} | ${c.result} | ${c.evidence.map((e) => e.summary).join('; ').replace(/\|/g, '/')} |`);
  return lines.join('\n') + '\n';
}
