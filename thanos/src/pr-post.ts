// Post the deploy record on the pull request with Thanos's GitHub App (docs/thanos-environments.md section 4b).
// Credentials come from the environment by reference and are never printed or recorded.

import { readFile } from 'node:fs/promises';
import { RETRY_WAITS_MS, retrySafe } from '../../access/http.ts';
import { signAppJwt } from '../../access/jwt.ts';
import type { DeploymentRecord } from './record.ts';
import { assertNoSecrets, scrub } from './secrets.ts';

export interface PostResult {
  posted: boolean;
  detail: string;
  statusUrl?: string;
  commentUrl?: string;
}

export const COMMENT_MARKER = '<!-- thanos-deploy-record -->';

/**
 * What the posted record needs and nothing more: the commit status, the comment (pull request comments are issue
 * comments), and finding the pull request of a commit. The app may hold more; the token does not.
 */
export const TOKEN_PERMISSIONS = { statuses: 'write', issues: 'write', pull_requests: 'read' } as const;

export function apiBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.THANOS_GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
}

/** How long one call, any further tries included, may take, and the waits before the second and the third try of a read. */
export const LIMITS: { timeoutMs: number; waitsMs: readonly number[] } = { timeoutMs: 30_000, waitsMs: RETRY_WAITS_MS };

async function gh(base: string, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const signal = AbortSignal.timeout(LIMITS.timeoutMs);
  const send = () => fetch(base + path, {
    method,
    headers: { accept: 'application/vnd.github+json', authorization: 'Bearer ' + token, 'user-agent': 'bcl-fleet-thanos', 'x-github-api-version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  type Said = { status: number; text: string };
  let cut: Said | undefined;
  const once = async (): Promise<Said> => {
    cut = undefined;
    const r = await send();
    try { return { status: r.status, text: await r.text() }; } catch (err) { cut = { status: r.status, text: '' }; throw err; }
  };
  // Only a read is sent again: a status or comment whose answer was lost may have been posted. An answer that breaks off part
  // way counts as a failed try, and after the last one as an answer without a body.
  const res = await (method === 'GET' ? retrySafe(once, signal, LIMITS.waitsMs) : once()).catch((err: unknown) => { if (cut) return cut; throw err; });
  let parsed: any = undefined;
  try { parsed = JSON.parse(res.text); } catch { /* empty */ }
  return { status: res.status, body: parsed };
}

/** Token for Thanos's GitHub App on this repository, or a reason it is not available. */
export async function thanosGitHubToken(repo: string, env: NodeJS.ProcessEnv = process.env): Promise<{ token?: string; detail: string }> {
  if (env.THANOS_GITHUB_TOKEN) return { token: env.THANOS_GITHUB_TOKEN, detail: 'token from THANOS_GITHUB_TOKEN' };
  const appId = env.THANOS_GITHUB_APP_ID;
  let key = env.THANOS_GITHUB_APP_PRIVATE_KEY;
  if (!key && env.THANOS_GITHUB_APP_PRIVATE_KEY_FILE) {
    try { key = await readFile(env.THANOS_GITHUB_APP_PRIVATE_KEY_FILE, 'utf8'); } catch { return { detail: 'THANOS_GITHUB_APP_PRIVATE_KEY_FILE could not be read' }; }
  }
  if (!appId || !key) return { detail: "Thanos's GitHub App credentials are not available (set THANOS_GITHUB_APP_ID and THANOS_GITHUB_APP_PRIVATE_KEY or THANOS_GITHUB_APP_PRIVATE_KEY_FILE, or THANOS_GITHUB_TOKEN)" };
  const base = apiBase(env);
  let jwt: string;
  try { jwt = signAppJwt(appId, key.replace(/\\n/g, '\n')); } catch { return { detail: "Thanos's GitHub App private key could not sign" }; }
  let installation = env.THANOS_GITHUB_APP_INSTALLATION_ID;
  if (!installation) {
    const r = await gh(base, jwt, 'GET', '/repos/' + repo + '/installation');
    if (r.status !== 200 || !r.body?.id) return { detail: "Thanos's GitHub App is not installed on " + repo + ' (HTTP ' + r.status + ')' };
    installation = String(r.body.id);
  }
  const t = await gh(base, jwt, 'POST', '/app/installations/' + installation + '/access_tokens', { repositories: [repo.split('/')[1]], permissions: TOKEN_PERMISSIONS });
  if ((t.status !== 201 && t.status !== 200) || !t.body?.token) return { detail: "could not get an installation token for Thanos's GitHub App (HTTP " + t.status + ')' };
  return { token: String(t.body.token), detail: "installation token for Thanos's GitHub App" };
}

export function deployComment(d: DeploymentRecord): string {
  const lines = [
    COMMENT_MARKER,
    '### Thanos deploy to ' + d.environment + ': ' + d.status,
    '',
    '| | |',
    '|---|---|',
    '| Commit | ' + d.sha + ' |',
    '| Environment | ' + d.product + '/' + d.environment + ' (' + d.cloud + ', via ' + d.via + ') |',
    '| Test environment URL | ' + (d.url ?? 'none') + ' |',
    '| Database | ' + (d.database ? d.database.engine + ', ' + (d.database.reachable ? 'reachable' : 'not reachable') : 'not checked') + ' |',
    '| Deployed at | ' + d.deployedAt + ' |',
  ];
  if (d.reason) lines.push('| Reason | ' + d.reason + ' |');
  lines.push('', d.status === 'deployed' ? 'Tessa tests this build at the test environment URL.' : 'This deploy failed; Tessa does not test a failed deploy.');
  const body = lines.join('\n');
  assertNoSecrets(body);
  return body;
}

export async function postDeployRecord(repo: string, pr: number | undefined, d: DeploymentRecord, env: NodeJS.ProcessEnv = process.env): Promise<PostResult> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { posted: false, detail: 'repository must be owner/repo' };
  const auth = await thanosGitHubToken(repo, env);
  if (!auth.token) return { posted: false, detail: 'not posted on the pull request: ' + auth.detail };
  const base = apiBase(env);
  const ok = d.status === 'deployed';
  const desc = scrub((ok ? 'deployed to ' + (d.url ?? d.environment) : 'deploy failed: ' + (d.reason ?? 'unknown reason'))).slice(0, 140);
  const st = await gh(base, auth.token, 'POST', '/repos/' + repo + '/statuses/' + d.sha, {
    state: ok ? 'success' : 'failure', context: 'thanos/deploy/' + d.environment, description: desc, ...(d.url && ok ? { target_url: d.url } : {}),
  });
  const statusOk = st.status === 201;
  let commentUrl: string | undefined;
  let commentOk = false;
  if (pr) {
    const body = deployComment(d);
    let existing: number | undefined;
    let listFailed: number | undefined;
    let complete = false;
    for (let page = 1; page <= 10 && !existing; page++) {
      const list = await gh(base, auth.token, 'GET', '/repos/' + repo + '/issues/' + pr + '/comments?per_page=100&page=' + page);
      if (list.status !== 200 || !Array.isArray(list.body)) { listFailed = list.status; break; }
      if (list.body.length < 100) complete = true;
      existing = list.body.find((c: { id: number; body?: string }) => (c.body ?? '').includes(COMMENT_MARKER))?.id;
    }
    if (!existing && (listFailed !== undefined || !complete)) {
      // Without the full list Thanos cannot tell whether his comment exists; a new one could duplicate it.
      return { posted: false, detail: 'not posted on ' + repo + '#' + pr + ': the existing comments could not be read' + (listFailed !== undefined ? ' (HTTP ' + listFailed + ')' : ' (more than 1000 comments)') + ', so no comment was added (commit status HTTP ' + st.status + ')', statusUrl: st.body?.url };
    }
    const c = existing
      ? await gh(base, auth.token, 'PATCH', '/repos/' + repo + '/issues/comments/' + existing, { body })
      : await gh(base, auth.token, 'POST', '/repos/' + repo + '/issues/' + pr + '/comments', { body });
    commentOk = c.status === 200 || c.status === 201;
    commentUrl = commentOk ? c.body?.html_url : undefined;
    if (!statusOk || !commentOk) return { posted: false, detail: 'posting on ' + repo + '#' + pr + ' failed (status HTTP ' + st.status + ', comment HTTP ' + c.status + ')', statusUrl: st.body?.url, commentUrl };
    return { posted: true, detail: 'posted the deploy record on ' + repo + '#' + pr + ' (commit status ' + (ok ? 'success' : 'failure') + ' and comment' + (existing ? ', comment updated' : '') + ')', statusUrl: st.body?.url, commentUrl };
  }
  return statusOk
    ? { posted: true, detail: 'posted the commit status thanos/deploy/' + d.environment + ' on ' + repo + '@' + d.sha.slice(0, 12), statusUrl: st.body?.url }
    : { posted: false, detail: 'posting the commit status on ' + repo + ' failed (HTTP ' + st.status + ')' };
}

/** Open pull requests whose head commit is this commit (docs/thanos-environments.md section 4b). */
export async function pullsForCommit(repo: string, sha: string, env: NodeJS.ProcessEnv = process.env): Promise<{ prs?: number[]; detail: string }> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { detail: 'repository must be owner/repo' };
  const auth = await thanosGitHubToken(repo, env);
  if (!auth.token) return { detail: auth.detail };
  const r = await gh(apiBase(env), auth.token, 'GET', '/repos/' + repo + '/commits/' + sha + '/pulls?per_page=100');
  if (r.status !== 200 || !Array.isArray(r.body)) return { detail: 'could not list the pull requests for commit ' + sha.slice(0, 12) + ' (HTTP ' + r.status + ')' };
  // The endpoint lists pull requests associated with the commit; keep only open ones whose head is this commit.
  const prs = (r.body as Array<{ number: number; state?: string; head?: { sha?: string } }>)
    .filter((x) => x.state === undefined || x.state === 'open')
    .filter((x) => typeof x.head?.sha !== 'string' || x.head.sha.toLowerCase() === sha.toLowerCase())
    .map((x) => Number(x.number));
  return { prs, detail: prs.length + ' open pull request(s) have commit ' + sha.slice(0, 12) + ' as their head' };
}

/** Every open pull request with its head commit. Throws when GitHub does not give the whole list. */
export async function openPulls(repo: string, env: NodeJS.ProcessEnv = process.env): Promise<Array<{ pr: number; sha: string }>> {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('repository must be owner/repo');
  const auth = await thanosGitHubToken(repo, env);
  if (!auth.token) throw new Error('the open pull requests could not be listed: ' + auth.detail);
  const out: Array<{ pr: number; sha: string }> = [];
  for (let page = 1; ; page++) {
    const r = await gh(apiBase(env), auth.token, 'GET', `/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=100&page=${page}`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`the open pull requests could not be listed (HTTP ${r.status})`);
    for (const p of r.body as Array<{ number?: number; head?: { sha?: string } }>) {
      if (!Number.isInteger(p.number) || !/^[0-9a-f]{40}$/.test(p.head?.sha ?? '')) throw new Error('the open pull requests could not be listed: one has no number or head commit');
      out.push({ pr: p.number!, sha: p.head!.sha! });
    }
    if (r.body.length < 100) return out;
  }
}

/** Why a commit of a pull request is no longer worth deploying, or undefined when it is the head or GitHub does not say. */
export async function pullMovedOn(repo: string, pr: number, sha: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  try {
    const auth = await thanosGitHubToken(repo, env);
    if (!auth.token) return undefined;
    const r = await gh(apiBase(env), auth.token, 'GET', '/repos/' + repo + '/pulls/' + pr);
    if (r.status !== 200) return undefined;
    if (r.body?.state === 'closed') return 'pull request #' + pr + ' is closed';
    const head = r.body?.head?.sha;
    return typeof head === 'string' && head.toLowerCase() !== sha ? 'pull request #' + pr + ' has moved on to ' + head.slice(0, 12) : undefined;
  } catch { return undefined; }
}

/** The first line of Tessa's result comment for a commit (qa/src/assemble.ts, COMBINED_COMMENT_MARKER). */
const testedMarker = (sha: string) => `<!-- tessa-qa-result: ${sha} -->`;

/**
 * Whether Tessa has posted her result for this commit on the pull request since then. Only an app's comment counts, not a
 * person's. It frees the test environment early and decides nothing else. False when GitHub does not say.
 */
export async function testedSince(repo: string, pr: number, sha: string, since: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const from = new Date(since);
    const auth = await thanosGitHubToken(repo, env);
    if (!auth.token) return false;
    for (let page = 1; page <= 10; page++) {
      const r = await gh(apiBase(env), auth.token, 'GET', `/repos/${repo}/issues/${pr}/comments?since=${from.toISOString().slice(0, 19)}Z&per_page=100&page=${page}`);
      if (r.status !== 200 || !Array.isArray(r.body)) return false;
      const found = (r.body as Array<{ body?: string; user?: { type?: string }; updated_at?: string }>)
        .some((c) => c.user?.type === 'Bot' && c.body?.trimStart().startsWith(testedMarker(sha)) && Date.parse(c.updated_at ?? '') > from.getTime());
      if (found || r.body.length < 100) return found;
    }
    return false;
  } catch { return false; }
}
