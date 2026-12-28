// Post or update Tessa's evidence comment. The token stays in memory and is never logged.

import { retrySafe } from '../../access/http.ts';
import { commentMarker } from './comment.ts';
import { assertNoSecrets } from './secrets.ts';

export interface GitHubComment {
  id: number;
  body: string;
}

export interface CommentPoster {
  list(repo: string, pr: number): Promise<GitHubComment[]>;
  create(repo: string, pr: number, body: string): Promise<{ url: string }>;
  update(repo: string, commentId: number, body: string): Promise<{ url: string }>;
}

function tokenFromEnv(): string | undefined {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
}

/** How long one GitHub call, its response body and any further tries included, may take. */
export const GITHUB_TIMEOUT_MS = 15_000;

async function githubFetch(path: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
  const token = tokenFromEnv();
  if (!token) throw new Error('no GitHub token in the environment; posting skipped');
  const headers = new Headers(init.headers);
  headers.set('accept', 'application/vnd.github+json');
  headers.set('authorization', `Bearer ${token}`);
  headers.set('user-agent', 'bcl-fleet-qa-browser');
  headers.set('x-github-api-version', '2022-11-28');
  const signal = AbortSignal.timeout(timeoutMs);
  const send = () => fetch(`https://api.github.com${path}`, { ...init, headers, signal });
  // Only a read is sent again: a comment whose answer was lost may have been posted. Its body is read inside the try,
  // so a connection that drops part way counts as a failed one.
  if ((init.method ?? 'GET') !== 'GET') return send();
  return retrySafe(async () => {
    const res = await send();
    return new Response(await res.text(), { status: res.status });
  }, signal);
}

export interface DeployStatus { url: string; at: string }

/**
 * What a CI/CD deploy said on this commit: the newest status `thanos/deploy/<environment>`, when Thanos's GitHub App
 * posted it as a success. Statuses do not carry the app's id, only its name, and any workflow can post one; the deploy
 * comment on the pull request says which name belongs to the id. Undefined when there is none or GitHub cannot be asked.
 */
export async function deployStatus(repo: string, pr: number, sha: string, environment: string, appId: string, timeoutMs = GITHUB_TIMEOUT_MS): Promise<DeployStatus | undefined> {
  const read = async <T>(path: string): Promise<T[]> => {
    const res = await githubFetch(path, timeoutMs);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json() as T[];
  };
  try {
    const all = await read<{ context?: string; state?: string; target_url?: string | null; created_at?: string; creator?: { login?: string; type?: string } | null }>(`/repos/${repo}/commits/${sha}/statuses?per_page=100`);
    const s = all.find((x) => x.context === `thanos/deploy/${environment}`);
    if (s?.state !== 'success' || s.creator?.type !== 'Bot' || !s.target_url || !/^https?:\/\//.test(s.target_url) || !s.created_at) return undefined;
    let slug: string | undefined;
    for (let page = 1; page <= 10 && !slug; page++) {
      const comments = await read<{ performed_via_github_app?: { id?: number; slug?: string } | null }>(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
      slug = comments.find((c) => String(c.performed_via_github_app?.id) === appId)?.performed_via_github_app?.slug;
      if (comments.length < 100) break;
    }
    return slug && s.creator.login === `${slug}[bot]` ? { url: s.target_url, at: s.created_at } : undefined;
  } catch { return undefined; }
}

export function githubPoster(timeoutMs = GITHUB_TIMEOUT_MS): CommentPoster {
  return {
    async list(repo, pr) {
      const comments: GitHubComment[] = [];
      for (let page = 1; page <= 10; page++) {
        const res = await githubFetch(`/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, timeoutMs);
        if (!res.ok) throw new Error(`list comments failed: HTTP ${res.status}`);
        const batch = await res.json() as Array<{ id: number; body?: string }>;
        comments.push(...batch.map((c) => ({ id: c.id, body: c.body ?? '' })));
        if (batch.length < 100) break;
      }
      return comments;
    },
    async create(repo, pr, body) {
      const res = await githubFetch(`/repos/${repo}/issues/${pr}/comments`, timeoutMs, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) throw new Error(`create comment failed: HTTP ${res.status}`);
      const json = await res.json() as { html_url: string };
      return { url: json.html_url };
    },
    async update(repo, commentId, body) {
      const res = await githubFetch(`/repos/${repo}/issues/comments/${commentId}`, timeoutMs, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body }),
      });
      if (!res.ok) throw new Error(`update comment failed: HTTP ${res.status}`);
      const json = await res.json() as { html_url: string };
      return { url: json.html_url };
    },
  };
}

export const livePoster: CommentPoster = githubPoster();

export async function postEvidenceComment(
  poster: CommentPoster,
  repo: string,
  pr: number,
  head_sha: string,
  body: string,
): Promise<{ url: string; updated: boolean }> {
  assertNoSecrets(body);
  const marker = commentMarker(head_sha);
  const existing = (await poster.list(repo, pr)).find((c) => c.body.includes(marker));
  if (existing) {
    const updated = await poster.update(repo, existing.id, body);
    return { url: updated.url, updated: true };
  }
  const created = await poster.create(repo, pr, body);
  return { url: created.url, updated: false };
}

export function hasGitHubToken(): boolean {
  return Boolean(tokenFromEnv());
}
