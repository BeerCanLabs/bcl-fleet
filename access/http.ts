// Minimal GitHub HTTP helper. Tokens stay in the Authorization header and are never logged.

import { AccessLayerError } from './errors.ts';

export interface GitHubResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubFetch = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<GitHubResponse>;

/** How long one GitHub request may take before it fails. */
export const GITHUB_TIMEOUT_MS = 20_000;

export const defaultGitHubFetch: GitHubFetch = (url, init) => fetch(url, init);

export async function githubJson(
  fetchFn: GitHubFetch,
  url: string,
  init: { method?: string; token: string; body?: unknown; jwt?: boolean; timeoutMs?: number },
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${init.token}`,
    'x-github-api-version': '2022-11-28',
  };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const method = init.method ?? 'GET';
  const ms = init.timeoutMs ?? GITHUB_TIMEOUT_MS;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The signal closes the connection; the race also ends the wait for a fetch that ignores it.
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      stop.abort();
      const after = method === 'GET' ? '' : '; it may or may not have been applied';
      fail(new AccessLayerError('github_timeout', `GitHub did not answer ${method} ${new URL(url).pathname} within ${ms / 1000} seconds${after}`, 504));
    }, ms);
  });
  const answer = async () => {
    const res = await fetchFn(url, { method, headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined, signal: stop.signal });
    let body: unknown = null;
    try { body = await res.json(); } catch { /* empty */ }
    return { status: res.status, body };
  };
  try {
    return await Promise.race([answer(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** GitHub GraphQL. The token stays in the Authorization header and is never logged. */
export async function githubGraphql(
  fetchFn: GitHubFetch,
  apiBase: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<{ status: number; data: unknown; errors: unknown }> {
  const { status, body } = await githubJson(fetchFn, `${apiBase.replace(/\/$/, '')}/graphql`, {
    method: 'POST',
    token,
    body: { query, variables },
  });
  const envelope = body as { data?: unknown; errors?: unknown } | null;
  return { status, data: envelope?.data ?? null, errors: envelope?.errors ?? null };
}
