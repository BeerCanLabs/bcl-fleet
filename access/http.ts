// Minimal GitHub HTTP helper. Tokens stay in the Authorization header and are never logged.

import { setTimeout as pause } from 'node:timers/promises';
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

/** Waits before the second and the third try of a safe request. Every try together stays inside the request's time limit. */
export const RETRY_WAITS_MS: readonly number[] = [250, 1000];

const TEMPORARY = new Set([500, 502, 503, 504]);

/**
 * Sends a request that only reads, and sends it again after a dropped connection or a temporary server error.
 * Never use it for a request that changes something: a failed answer does not say whether the change was made.
 */
export async function retrySafe<T extends { status: number }>(send: () => Promise<T>, signal: AbortSignal, waits = RETRY_WAITS_MS): Promise<T> {
  for (let tries = 0; ; tries++) {
    const last = tries >= waits.length;
    try {
      const res = await send();
      if (last || signal.aborted || !TEMPORARY.has(res.status)) return res;
    } catch (err) {
      if (last || signal.aborted) throw err;
    }
    await pause(waits[tries], undefined, { signal }).catch(() => signal.throwIfAborted());
  }
}

export const defaultGitHubFetch: GitHubFetch = (url, init) => fetch(url, init);

export async function githubJson(
  fetchFn: GitHubFetch,
  url: string,
  init: { method?: string; token: string; body?: unknown; jwt?: boolean; timeoutMs?: number; /** Only reads, whatever its method. A GET always does. */ safe?: boolean },
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${init.token}`,
    'x-github-api-version': '2022-11-28',
  };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const method = init.method ?? 'GET';
  const safe = init.safe ?? method === 'GET';
  const ms = init.timeoutMs ?? GITHUB_TIMEOUT_MS;
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The signal closes the connection; the race also ends the wait for a fetch that ignores it.
  const late = new Promise<never>((_, fail) => {
    timer = setTimeout(() => {
      stop.abort();
      const after = safe ? '' : '; it may or may not have been applied';
      fail(new AccessLayerError('github_timeout', `GitHub did not answer ${method} ${new URL(url).pathname} within ${ms / 1000} seconds${after}`, 504));
    }, ms);
  });
  const answer = async () => {
    const res = await fetchFn(url, { method, headers, body: init.body !== undefined ? JSON.stringify(init.body) : undefined, signal: stop.signal });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch (err) {
      // Empty or not JSON: no body. A read whose connection dropped part way is a failed try, not an empty answer.
      if (safe && !(err instanceof SyntaxError)) throw err;
    }
    return { status: res.status, body };
  };
  try {
    return await Promise.race([safe ? retrySafe(answer, stop.signal) : answer(), late]);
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
    safe: !/\bmutation\b/.test(query),
  });
  const envelope = body as { data?: unknown; errors?: unknown } | null;
  return { status, data: envelope?.data ?? null, errors: envelope?.errors ?? null };
}
