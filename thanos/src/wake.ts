// A CI/CD deploy that fails starts Thanos (docs/thanos-environments.md section 4d). One that succeeds starts nobody.
// The job asks the factory once, with a token given to it by reference that can do nothing but that.

import type { DeploymentRecord } from './record.ts';
import { rememberSecretValue, scrub } from './secrets.ts';

/** Which agent the CI/CD job starts, and where its token is kept: the name of a secret, never its value. */
export interface WakeRef { url: string; agent: string; tokenSecret: string }

export interface WakeResult { started: boolean; detail: string }

export type DeployFailure = Pick<DeploymentRecord, 'product' | 'environment' | 'reason'> & Partial<Pick<DeploymentRecord, 'cloud' | 'sha' | 'pr' | 'url'>> & { repo?: string };

const AGENT = /^[a-z0-9][a-z0-9-]{0,99}$/;
const NOT_SET_UP = 'Thanos was not started: this job has no factory address and token; give them with cicd --create --wake-url <factory> --wake-agent <agent id> --wake-token-secret <secret>';

/** The factory's address without a trailing slash, or undefined when a token must not be sent there. */
export function factoryAddress(url: string): string | undefined {
  if (!/^[A-Za-z0-9:/._[\]-]{1,300}$/.test(url) || !URL.canParse(url)) return undefined;
  const u = new URL(url);
  const here = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.username || u.password || (u.protocol !== 'https:' && !(here && u.protocol === 'http:'))) return undefined;
  return url.replace(/\/+$/, '');
}

export function wakeRefProblem(w: WakeRef): string | undefined {
  if (!factoryAddress(w.url)) return '--wake-url must be the factory\'s https address';
  if (!AGENT.test(w.agent)) return '--wake-agent must be the id of the installed Thanos, for example acme-thanos';
  if (!/^(arn:aws:secretsmanager:[A-Za-z0-9:/_-]{1,200}|[A-Za-z0-9_/-]{1,255})$/.test(w.tokenSecret)) return '--wake-token-secret must be the name (or AWS ARN) of a secret, never the token itself';
  return undefined;
}

/**
 * Start Thanos once with what is known about the failure. Sent once and never again: when no answer came the run may
 * have started. The key is the same for one build, so a factory that knows start keys starts one run for it.
 */
export async function wakeThanos(f: DeployFailure, env: NodeJS.ProcessEnv = process.env): Promise<WakeResult> {
  const [url, agent, token] = [env.THANOS_WAKE_URL?.trim(), env.THANOS_WAKE_AGENT?.trim(), env.THANOS_WAKE_TOKEN?.trim()];
  if (!url || !agent || !token) return { started: false, detail: NOT_SET_UP };
  rememberSecretValue(token);
  const base = factoryAddress(url);
  if (!base || !AGENT.test(agent)) return { started: false, detail: 'Thanos was not started: THANOS_WAKE_URL or THANOS_WAKE_AGENT is not usable' };
  const build = env.CODEBUILD_BUILD_ID || env.BCL_CI_BUILD_ID || undefined;
  // On AWS one image build can start two deploy jobs, because its event may be delivered twice.
  const image = env.BCL_BUILD_ID || undefined;
  const key = 'deploy-failed:' + (image ?? build ?? [f.product, f.environment, f.sha ?? 'unknown'].join('/'));
  const reason = scrub(f.reason ?? 'no reason recorded').slice(0, 2_000);
  const event = {
    type: 'deploy-failed', id: key, at: new Date().toISOString(), product: f.product,
    ...(f.repo ? { repo: f.repo } : {}), ...(f.pr ? { pr: f.pr } : {}), ...(f.sha ? { head_sha: f.sha } : {}),
    payload: { environment: f.environment, reason, ...(f.cloud ? { cloud: f.cloud } : {}), ...(f.url ? { url: f.url } : {}), ...(build ? { build } : {}), ...(image ? { image_build: image } : {}) },
  };
  const message = `The CI/CD deploy of ${f.product} to ${f.environment} failed. The event says for which commit and why. Find the cause, fix what is yours to fix, and file a ticket for the rest.`;
  try {
    const r = await fetch(`${base}/api/v1/agents/${encodeURIComponent(agent)}/wake`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ input: { source: 'cicd-deploy', event, message, startKey: key } }),
    });
    return r.status === 200 || r.status === 202
      ? { started: true, detail: `started ${agent} with the failure` }
      : { started: false, detail: `${agent} was not started: the factory answered HTTP ${r.status}` };
  } catch { return { started: false, detail: `the factory gave no answer, so it is not known whether ${agent} was started` }; }
}

/**
 * The same start for when the deploy tool did not run, or died before it could say so: only curl is needed. A shell command that does nothing
 * when `done` exists. `build` is how the CI system writes its build id; `sh` escapes a dollar sign for its spec format.
 */
export function wakeCommand(o: { done: string; stage: string; build: string; image?: string; product: string; environment: string; repo?: string; sha?: string; sh?: (s: string) => string }): string {
  const esc = o.sh ?? ((s: string) => s);
  // A job started by hand has no image build.
  const key = 'deploy-failed:' + (o.image ? `\${${o.image.slice(1)}:-${o.build}}` : o.build);
  const at = esc('$(date -u +%Y-%m-%dT%H:%M:%SZ)');
  const event = `{"type":"deploy-failed","id":"${key}","at":"${at}","product":"${o.product}"${o.repo ? `,"repo":"${o.repo}"` : ''}${o.sha ? `,"head_sha":"${o.sha}"` : ''},"payload":{"environment":"${o.environment}","reason":"the job stopped: ${o.stage}","build":"${o.build}"${o.image ? `,"image_build":"${o.image}"` : ''}}}`;
  const body = `{"input":{"source":"cicd-deploy","event":${event},"message":"The CI/CD deploy of ${o.product} to ${o.environment} stopped. Read the log of the build in the event, fix what is yours to fix, and file a ticket for the rest.","startKey":"${key}"}}`;
  return `test -f ${o.done} || curl -sS -m 20 -o /dev/null -w "starting Thanos: the factory answered HTTP %{http_code}\\n" -X POST "${esc('$THANOS_WAKE_URL')}/api/v1/agents/${esc('$THANOS_WAKE_AGENT')}/wake" -H "authorization: Bearer ${esc('$THANOS_WAKE_TOKEN')}" -H "content-type: application/json" -H "idempotency-key: ${key}" -d "${body.replaceAll('"', '\\"')}" || true`;
}
