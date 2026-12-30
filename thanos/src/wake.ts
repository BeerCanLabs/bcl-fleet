// A CI/CD deploy that fails starts Thanos (docs/thanos-environments.md section 4d). One that succeeds starts nobody.
// The job calls Thanos's own hook on the factory once, signed with a secret given to it by reference that can start him and
// do nothing else.

import { createHash, createHmac } from 'node:crypto';
import type { DeploymentRecord } from './record.ts';
import { rememberSecretValue, scrub } from './secrets.ts';

/** Which agent the CI/CD job starts, and where the secret of its hook is kept: its name, never its value. */
export interface WakeRef { url: string; agent: string; secret: string }

export interface WakeResult { started: boolean; detail: string }

export type DeployFailure = Pick<DeploymentRecord, 'product' | 'environment' | 'reason'> & Partial<Pick<DeploymentRecord, 'cloud' | 'sha' | 'pr' | 'url'>> & { repo?: string };

const AGENT = /^[a-z0-9][a-z0-9-]{0,99}$/;
const NOT_SET_UP = 'Thanos was not started: this job has no factory address and hook secret; give them with cicd --create --wake-url <factory> --wake-agent <agent id> --wake-secret <name of the secret>';

const LINE_BREAK = 'the stored hook secret ends with a line break; store it without one, in both places';
const OTHER_SECRET = 'the job and the hook do not have the same secret, or the agent has no hook';

/** The factory's address without a trailing slash, or undefined when nothing must be sent there. */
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
  if (!/^(arn:aws:secretsmanager:[A-Za-z0-9:/_-]{1,200}|[A-Za-z0-9_/-]{1,255})$/.test(w.secret)) return '--wake-secret must be the name (or AWS ARN) of a secret, never the secret itself';
  return undefined;
}

/**
 * Start Thanos once with what is known about the failure. Sent once and never again: when no answer came the run may
 * have started. The delivery id is the same for one build, and the factory starts one run for each delivery id.
 */
export async function wakeThanos(f: DeployFailure, env: NodeJS.ProcessEnv = process.env): Promise<WakeResult> {
  const [url, agent, secret] = [env.THANOS_WAKE_URL?.trim(), env.THANOS_WAKE_AGENT?.trim(), env.THANOS_WAKE_SECRET];
  if (!url || !agent || !secret?.trim()) return { started: false, detail: NOT_SET_UP };
  rememberSecretValue(secret);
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
  // The factory gives an agent only the message, so the event is in it as well.
  const message = `The CI/CD deploy of ${f.product} to ${f.environment} failed. The event says for which commit and why. Find the cause, fix what is yours to fix, and file a ticket for the rest. The event: ${JSON.stringify(event)}`;
  const body = JSON.stringify({ source: 'cicd-deploy', event, message });
  try {
    const r = await fetch(`${base}/api/v1/hooks/${encodeURIComponent(agent)}`, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-factory-signature': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'), 'x-github-delivery': createHash('sha256').update(key).digest('hex') },
      body,
    });
    if (r.status === 202) {
      // The factory also takes a run whose start failed at once; the answer is that run.
      const run = await r.json().catch(() => undefined) as { state?: unknown } | undefined;
      return run?.state === 'FAILED' || run?.state === 'CANCELLED'
        ? { started: false, detail: `${agent} was not started: the factory took the event, and the run ended at once as ${run.state}` }
        : { started: true, detail: `started ${agent} with the failure` };
    }
    // 200 is a delivery that starts no run: one it had before, or one it does not act on.
    if (r.status === 200) {
      const said = await r.json().catch(() => undefined) as { duplicate?: unknown } | undefined;
      return { started: false, detail: said?.duplicate === true ? `${agent} was not started again: an earlier failure of this build was already sent to the factory` : `${agent} was not started: the factory took the event and did not act on it` };
    }
    return { started: false, detail: `${agent} was not started: the factory answered HTTP ${r.status}${r.status === 401 ? '; ' + (/[\r\n]$/.test(secret) ? LINE_BREAK : OTHER_SECRET) : ''}` };
  } catch { return { started: false, detail: `the factory gave no answer, so it is not known whether ${agent} was started` }; }
}

/**
 * HMAC-SHA256 with what every shell has. The secret stays in the shell itself: a program such as openssl would need it as an
 * argument, which other programs can read. Checked against node:crypto in routine-deploy.test.ts. No single quotes in it.
 */
const SIGN = `set +x
sum() { sha256sum | cut -c1-64; }
hex() { od -An -v -tx1 | tr -d " \\n"; }
raw() { for x in $(echo "$1" | sed "s/../& /g"); do printf "\\\\$(printf %03o "$((0x$x ^ $2))")"; done; }
key=$(printf %s "$THANOS_WAKE_SECRET" | hex)
case $key in *0a|*0d) echo "starting Thanos: ${LINE_BREAK}";; esac
[ \${#key} -le 128 ] || key=$(printf %s "$THANOS_WAKE_SECRET" | sum)
while [ \${#key} -lt 128 ]; do key=\${key}00; done
inner=$({ raw "$key" 0x36; printf %s "$body"; } | sum)
sign=$({ raw "$key" 0x5c; raw "$inner" 0; } | sum)`;

/** The programs that the command below runs. */
const NEEDS = 'curl sha256sum cut od tr sed date';

/**
 * The same start for when the deploy tool did not run, or died before it could say so: only a shell and curl are needed. It
 * does nothing when `done` exists. `build` is how the CI system writes its build id; `sh` escapes a dollar sign for its spec
 * format, for everything that the CI system itself must not fill in.
 */
export function wakeCommand(o: { done: string; stage: string; build: string; image?: string; product: string; environment: string; repo?: string; sha?: string; sh?: (s: string) => string }): string {
  const esc = o.sh ?? ((s: string) => s);
  // A job started by hand has no image build.
  const key = 'deploy-failed:' + (o.image ? `\${${o.image.slice(1)}:-${o.build}}` : o.build);
  const at = esc('$(date -u +%Y-%m-%dT%H:%M:%SZ)');
  const event = `{"type":"deploy-failed","id":"${key}","at":"${at}","product":"${o.product}"${o.repo ? `,"repo":"${o.repo}"` : ''}${o.sha ? `,"head_sha":"${o.sha}"` : ''},"payload":{"environment":"${o.environment}","reason":"the job stopped: ${o.stage}","build":"${o.build}"${o.image ? `,"image_build":"${o.image}"` : ''}}}`;
  const body = `{"source":"cicd-deploy","event":${event},"message":"The CI/CD deploy of ${o.product} to ${o.environment} stopped. Read the log of the build, fix what is yours to fix, and file a ticket for the rest. The job stopped: ${o.stage}. Build: ${o.build}.${o.repo ? ` Repo: ${o.repo}.` : ''}${o.sha ? ` Commit: ${o.sha}.` : ''}"}`;
  return `test -f ${o.done} || {
missing=
for t in ${NEEDS}; do command -v ${esc('$t')} > /dev/null || missing="${esc('$missing $t')}"; done
if [ -n "${esc('$missing')}" ]; then echo "Thanos was not started: this image has no${esc('$missing')}"; else
body="${body.replaceAll('"', '\\"')}"
${esc(SIGN)}
curl -sS -m 20 -o /dev/null -w "starting Thanos: the factory answered HTTP %{http_code} (202: accepted; 200: nobody started, usually because this build was sent before; 401: not the same secret, or no hook)\\n" -X POST "${esc('$THANOS_WAKE_URL')}/api/v1/hooks/${esc('$THANOS_WAKE_AGENT')}" -H "content-type: application/json" -H "x-factory-signature: sha256=${esc('$sign')}" -H "x-github-delivery: ${esc('$(')}printf %s "${key}" | sum)" --data-binary "${esc('$body')}" || true
fi
}`;
}
