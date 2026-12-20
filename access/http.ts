// Minimal GitHub HTTP helper. Tokens stay in the Authorization header and are never logged.

export interface GitHubResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubFetch = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<GitHubResponse>;

export const defaultGitHubFetch: GitHubFetch = (url, init) => fetch(url, init);

export async function githubJson(
  fetchFn: GitHubFetch,
  url: string,
  init: { method?: string; token: string; body?: unknown; jwt?: boolean },
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${init.token}`,
    'x-github-api-version': '2022-11-28',
  };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetchFn(url, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  let body: unknown = null;
  try { body = await res.json(); } catch { /* empty */ }
  return { status: res.status, body };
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
