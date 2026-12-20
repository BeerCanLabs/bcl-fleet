import { assertNoSecrets } from '../secrets/detect.ts';
import { COMMENT_MARKER } from './summary.ts';

export interface PostRequest {
  repo: string;
  pr: number;
  body: string;
  token: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

interface GhComment {
  id: number;
  body?: string;
  html_url?: string;
}

function headers(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'bcl-fleet-qa-load',
  };
}

/** Post or update the Tessa load-check comment. The token stays in memory and is never written. */
export async function postSummary(req: PostRequest): Promise<{ comment_url: string; updated: boolean }> {
  assertNoSecrets(req.body);
  if (!/^[^/]+\/[^/]+$/.test(req.repo)) throw new Error('repo must be owner/name');
  const api = (req.apiBase ?? 'https://api.github.com').replace(/\/$/, '');
  const fetchImpl = req.fetchImpl ?? fetch;
  const listUrl = `${api}/repos/${req.repo}/issues/${req.pr}/comments?per_page=100`;
  const listed = await fetchImpl(listUrl, { headers: headers(req.token) });
  if (!listed.ok) throw new Error(`github_list_comments_failed: ${listed.status}`);
  const comments = (await listed.json()) as GhComment[];
  const existing = comments.find((c) => (c.body ?? '').includes(`<!-- ${COMMENT_MARKER}:`));
  if (existing) {
    const patched = await fetchImpl(`${api}/repos/${req.repo}/issues/comments/${existing.id}`, {
      method: 'PATCH',
      headers: { ...headers(req.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: req.body }),
    });
    if (!patched.ok) throw new Error(`github_update_comment_failed: ${patched.status}`);
    const json = (await patched.json()) as GhComment;
    return { comment_url: json.html_url ?? existing.html_url ?? '', updated: true };
  }
  const created = await fetchImpl(`${api}/repos/${req.repo}/issues/${req.pr}/comments`, {
    method: 'POST',
    headers: { ...headers(req.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: req.body }),
  });
  if (!created.ok) throw new Error(`github_create_comment_failed: ${created.status}`);
  const json = (await created.json()) as GhComment;
  return { comment_url: json.html_url ?? '', updated: false };
}
