// Tessa's browser and load checks as a CI job (docs/agent-ci-jobs.md). On a factory she has no browser and no shell, so she
// starts this job in the product's repository and reads what it leaves. She sends the story and the records of the version
// to test; the job tests the address in the deployment record and no other. It holds no key and posts nothing.
//   GITHUB_EVENT_PATH=<file> node qa/src/agent-job.ts --out <dir>

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bareHost } from './allowlist.ts';
import { runTessaOnEnvironment, type DeploymentRecord, type EnvironmentRecord } from './environment.ts';
import { assertNoSecrets } from './secrets.ts';
import { runTessa } from './tessa.ts';

export const MAX_REQUEST = 60_000;
const slug = /^[a-z0-9][a-z0-9-]{0,40}$/;
const path = /^\/[A-Za-z0-9._~/-]{0,200}$/;

/** environment: the browser checks and the database check. load: the browser checks and the load checks. */
export interface TessaRequest {
  checks: 'environment' | 'load';
  product: string; environment: EnvironmentRecord; deployment: DeploymentRecord;
  story: string; storyNumber: number; pr: number; headSha: string;
  healthPath?: string; apiPath?: string;
}
const FIELDS = ['checks', 'product', 'environment', 'deployment', 'story', 'storyNumber', 'pr', 'headSha', 'healthPath', 'apiPath'];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const whole = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 999_999_999;

export function readRequest(text: string | undefined): TessaRequest {
  if (!text?.trim()) throw new Error('the request is empty');
  if (text.length > MAX_REQUEST) throw new Error(`the request is longer than ${MAX_REQUEST} characters`);
  let r: unknown;
  try { r = JSON.parse(text); } catch { throw new Error('the request is not JSON'); }
  if (!isObject(r)) throw new Error('the request must be an object');
  const extra = Object.keys(r).filter((k) => !FIELDS.includes(k));
  if (extra.length) throw new Error(`the request has an unknown field: ${JSON.stringify(extra[0]!.slice(0, 40))}`);
  if (r.checks !== 'environment' && r.checks !== 'load') throw new Error('checks must be environment or load');
  if (typeof r.product !== 'string' || !slug.test(r.product)) throw new Error('product is not usable');
  for (const k of ['storyNumber', 'pr'] as const) if (!whole(r[k])) throw new Error(`${k} is not usable`);
  if (typeof r.headSha !== 'string' || !/^[0-9a-f]{40}$/.test(r.headSha)) throw new Error('headSha is not a commit');
  if (typeof r.story !== 'string' || !r.story.trim()) throw new Error('story is empty');
  for (const k of ['healthPath', 'apiPath'] as const) if (r[k] !== undefined && (typeof r[k] !== 'string' || !path.test(r[k]) || r[k].startsWith('//'))) throw new Error(`${k} is not a path`);
  const [e, d] = [r.environment, r.deployment];
  if (!isObject(e) || e.product !== r.product || typeof e.environment !== 'string' || !slug.test(e.environment)) throw new Error('the environment record is not of this product');
  if (e.cloud !== 'aws' && e.cloud !== 'gcp') throw new Error('a CI job is for AWS and Google Cloud');
  if (!isObject(d) || d.product !== r.product || typeof d.environment !== 'string' || !slug.test(d.environment)) throw new Error('the deployment record is not of this product');
  return r as unknown as TessaRequest;
}

export async function runRequest(text: string | undefined, o: { repo: string; out: string }): Promise<number> {
  mkdirSync(o.out, { recursive: true });
  const save = (v: object) => { assertNoSecrets(v); writeFileSync(join(o.out, 'result.json'), JSON.stringify(v, null, 2) + '\n'); };
  let r: TessaRequest;
  try {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(o.repo)) throw new Error('the repository of the job is not known');
    r = readRequest(text);
  } catch (e) { save({ ok: false, refused: true, reason: (e as Error).message }); return 2; }
  // `asked` tells Tessa whether this was her question: anyone who may write to the repository can start this job with another.
  const about = { checks: r.checks, product: r.product, headSha: r.headSha, pr: r.pr, asked: { checks: r.checks, healthPath: r.healthPath ?? null, apiPath: r.apiPath ?? null, story: r.story, storyNumber: r.storyNumber, deployment: r.deployment } };
  save({ ok: false, ...about, reason: 'the job stopped before the checks ended' });
  const common = { repo: o.repo, pr: r.pr, head_sha: r.headSha, story: r.storyNumber, storyMarkdown: r.story };
  const stateDir = mkdtempSync(join(tmpdir(), 'tessa-job-'));
  try {
    if (r.checks === 'load') {
      const d = r.deployment;
      if (d.status !== 'deployed' || !d.url || d.sha !== r.headSha) throw new Error(`nothing to test: the deployment record is not of a working deploy of ${r.headSha}`);
      const t = await runTessa({ ...common, target_url: d.url, target_kind: 'non-prod', allowed_hosts: [bareHost(new URL(d.url).hostname)], production: false, artifact_dir: o.out });
      save({ ok: true, ...about, result: t.result, comment: t.comment });
      return 0;
    }
    const folder = join(stateDir, 'environments', r.product, 'deployments');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(stateDir, 'environments', `${r.product}.json`), JSON.stringify(r.environment));
    writeFileSync(join(folder, `${r.deployment.environment}.json`), JSON.stringify(r.deployment));
    const t = await runTessaOnEnvironment({ ...common, stateDir, product: r.product, environment: r.deployment.environment, artifact_dir: o.out, health_path: r.healthPath, api_path: r.apiPath, recordsGiven: true });
    save({ ok: true, ...about, tested: t.environment, result: t.result, comment: t.comment });
    return 0; // the checks ran; whether they passed is in the result
  } catch (e) {
    save({ ok: false, ...about, reason: (e as Error).message.slice(0, 2_000) });
    return 1;
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const i = process.argv.indexOf('--out');
  if (i < 0 || !process.argv[i + 1]) { console.error('usage: agent-job.ts --out <dir>'); process.exit(2); }
  const env = process.env;
  // As GitHub recorded it when the run was started; the calling file cannot change it, and it is in no log.
  let request: string | undefined;
  try { request = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH!, 'utf8')).inputs.request; } catch { /* refused as empty */ }
  process.exitCode = await runRequest(request, { repo: env.GITHUB_REPOSITORY ?? '', out: resolve(process.argv[i + 1]!) });
}
