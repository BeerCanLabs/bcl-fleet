// A GitHub for one repo that keeps what is written to it: issues, comments, branches with files, pull requests, reviews and
// checks. A caller is known by its run token. Only what the fleet's tools ask for is here; anything else is a 404 the test sees in `missed`.
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

type User = { login: string; type: 'Bot' | 'User' };
interface Issue { number: number; title: string; body: string; state: string; state_reason?: string; labels: Array<{ name: string }>; user: User; html_url: string }
interface Pull { number: number; title: string; body: string; state: string; merged: boolean; user: User; branch: string; draft: boolean; merge_commit_sha?: string; merged_at?: string }
type Check = { name: string; status: string; conclusion: string | null; details_url?: string; output?: { title: string }; app?: { slug: string } };

export const PAT: User = { login: 'pat', type: 'User' };

export class FakeGitHub {
  readonly repo: string;
  readonly issues = new Map<number, Issue>();
  readonly pulls = new Map<number, Pull>();
  readonly comments = new Map<number, Array<Record<string, unknown>>>();
  readonly reviews = new Map<number, Array<Record<string, unknown>>>();
  readonly branches = new Map<string, Record<string, string>>([['main', {}]]);
  readonly writes: string[] = [];
  readonly missed: string[] = [];
  /** What was posted on a commit, newest first. */
  statuses: (sha: string) => unknown[] = () => [];
  /** Commits that are older than every other one they are compared with. */
  readonly older = new Set<string>();
  /** Who holds which run token. */
  readonly tokens = new Map<string, User>();
  /** The checks of a head, asked each time; `look` counts how often for that head. */
  checks: (sha: string, look: number) => Check[] = () => [{ name: 'test', status: 'completed', conclusion: 'success' }];
  /** Seconds the clock is ahead of the real one. */
  ahead = 0;
  url = '';
  /** The commit a branch was moved to by hand, so that the same files can have another sha. */
  private readonly moved = new Map<string, string>();
  private readonly objects = new Map<string, Record<string, string>>();
  private looks = new Map<string, number>();
  private last = 0;
  private server?: Server;

  constructor(repo: string) { this.repo = repo; }

  private now(): string {
    this.last = Math.max(this.last + 1, Math.floor(Date.now() / 1000) + this.ahead);
    return new Date(this.last * 1000).toISOString().replace('.000Z', 'Z');
  }

  sha(branch: string): string { return createHash('sha1').update(JSON.stringify([branch === 'main' ? 'main' : 'branch', this.branches.get(branch), ...(this.moved.has(branch) ? [this.moved.get(branch)] : [])])).digest('hex'); }

  /** Keeps a tree of files and gives its sha. */
  private tree(files: Record<string, string>): string {
    const sha = createHash('sha1').update(JSON.stringify(['tree', files])).digest('hex');
    this.objects.set(sha, files);
    return sha;
  }

  private next(): number { return Math.max(0, ...this.issues.keys(), ...this.pulls.keys()) + 1; }

  say(on: number, user: User, body: string): Record<string, unknown> {
    const at = this.now();
    const made = { id: this.writes.length + 1, user, body, created_at: at, updated_at: at, html_url: `https://github.example/${this.repo}/issues/${on}#c${this.writes.length}` };
    this.comments.set(on, [...(this.comments.get(on) ?? []), made]);
    return made;
  }

  /** The records of one kind on an issue or pull request. */
  said(on: number, marker: string): string[] {
    return (this.comments.get(on) ?? []).map((c) => String(c.body)).filter((b) => b.includes(`<!-- ${marker} `));
  }

  merge(number: number): void {
    const pull = this.pulls.get(number)!;
    this.branches.set('main', { ...this.branches.get('main')!, ...this.branches.get(pull.branch)! });
    pull.state = 'closed';
    pull.merged = true;
    pull.merged_at = this.now();
    // Every merge is a commit of its own, also one that brings no new file.
    pull.merge_commit_sha = createHash('sha1').update(`merge ${number}`).digest('hex');
    for (const [, n] of pull.body.matchAll(/\bcloses #(\d+)/gi)) if (this.issues.has(Number(n))) this.issues.get(Number(n))!.state = 'closed';
  }

  /** An agent pushes a branch and opens its pull request, or pushes to the one it has. */
  push(branch: string, files: Record<string, string>, body: string, user: User): number {
    const there = [...this.pulls.values()].find((p) => p.branch === branch && p.state === 'open');
    this.branches.set(branch, { ...(this.branches.get(branch) ?? this.branches.get('main')!), ...files });
    if (there) return there.number;
    const number = this.next();
    this.pulls.set(number, { number, title: body, body, state: 'open', merged: false, draft: false, user, branch });
    return number;
  }

  private changed(pull: Pull): string[] {
    const [mine, main] = [this.branches.get(pull.branch)!, this.branches.get('main')!];
    return Object.keys(mine).filter((f) => mine[f] !== main[f]);
  }

  private pull(p: Pull): Record<string, unknown> {
    const repo = { full_name: this.repo, default_branch: 'main' };
    return { ...p, merged_at: p.merged_at ?? null, html_url: `https://github.example/${this.repo}/pull/${p.number}`, changed_files: this.changed(p).length, head: { ref: p.branch, sha: this.sha(p.branch), repo }, base: { ref: 'main', repo } };
  }

  private get(path: string[], query: URLSearchParams): unknown {
    const at = path.join('/');
    const files = (ref: string) => this.branches.get(ref) ?? [...this.branches].find(([b]) => this.sha(b) === ref)?.[1];
    if (at === '') return { default_branch: 'main' };
    if (path[0] === 'collaborators') return { permission: path[1] === 'pat' ? 'write' : 'read' };
    if (path[0] === 'contents') {
      const said = files(query.get('ref') ?? 'main')?.[path.slice(1).join('/')];
      const below = Object.keys(files(query.get('ref') ?? 'main') ?? {}).filter((f) => f.startsWith(`${path.slice(1).join('/')}/`));
      if (below.length) return below.map((f) => ({ name: f.split('/').at(-1) }));
      return said === undefined ? undefined : { content: Buffer.from(said).toString('base64'), sha: createHash('sha1').update(said).digest('hex') };
    }
    if (path[0] === 'git') { const b = path.slice(3).join('/'); return this.branches.has(b) ? { object: { sha: this.sha(b) } } : undefined; }
    if (at === 'branches/main') return { commit: { sha: this.sha('main'), commit: { tree: { sha: this.tree(this.branches.get('main')!) } } }, protection: { required_status_checks: { contexts: [], checks: [] } } };
    if (path[0] === 'branches') { const b = path.slice(1).join('/'); return this.branches.has(b) ? { commit: { sha: this.sha(b), commit: { tree: { sha: this.tree(this.branches.get(b)!) } } } } : undefined; }
    if (at === 'rules/branches/main') return [];
    if (path[0] === 'compare' && this.older.has(path[1]!.split('...')[1]!)) return { status: 'behind' };
    if (at === 'commits') return [{ sha: this.sha('main'), html_url: `https://github.example/${this.repo}/commit/${this.sha('main')}` }];
    if (path[0] === 'commits' && path[2] === 'check-runs') {
      const look = (this.looks.get(path[1]!) ?? 0) + 1;
      this.looks.set(path[1]!, look);
      return { check_runs: this.checks(path[1]!, look) };
    }
    if (path[0] === 'commits' && path[2] === 'statuses') return this.statuses(path[1]!);
    if (path[0] === 'commits' && path[2] === 'status') return { statuses: [] };
    if (at === 'pulls') return [...this.pulls.values()].filter((p) => (query.get('state') === 'all' || p.state === 'open') && (!query.get('head') || query.get('head')!.endsWith(`:${p.branch}`))).map((p) => this.pull(p));
    if (path[0] === 'pulls') {
      const p = this.pulls.get(Number(path[1]));
      if (!p) return undefined;
      if (path.length === 2) return this.pull(p);
      if (path[2] === 'reviews') return this.reviews.get(p.number) ?? [];
      if (path[2] === 'files') {
        return this.changed(p).map((filename) => {
          const lines = this.branches.get(p.branch)![filename]!.split('\n').slice(0, -1);
          return { filename, sha: createHash('sha1').update(this.branches.get(p.branch)![filename]!).digest('hex'), status: 'added', additions: lines.length, deletions: 0, changes: lines.length, patch: `@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}` };
        });
      }
    }
    if (at === 'issues') return [...this.issues.values()].reverse().filter((i) => (query.get('state') === 'all' || i.state === 'open') && (!query.get('labels') || i.labels.some((l) => l.name === query.get('labels'))));
    if (path[0] === 'issues') {
      const n = Number(path[1]);
      if (path[2] === 'comments') return this.comments.get(n) ?? [];
      // A pull request that names an issue is in that issue's timeline.
      if (path[2] === 'timeline') {
        return [...this.pulls.values()].filter((p) => new RegExp(`#${n}\\b`).test(p.body)).map((p) => ({
          event: 'cross-referenced', actor: p.user, source: { issue: { number: p.number, pull_request: {}, user: p.user, body: p.body, repository: { full_name: this.repo } } },
        }));
      }
      return this.issues.get(n);
    }
    return undefined;
  }

  private write(method: string, path: string[], body: Record<string, any>, user: User): [number, unknown] {
    const at = path.join('/');
    this.writes.push(`${user.login} ${method} ${at}`);
    if (at === 'issues') {
      const number = this.next();
      const issue: Issue = { number, title: body.title, body: body.body, state: 'open', labels: (body.labels ?? []).map((name: string) => ({ name })), user, html_url: `https://github.example/${this.repo}/issues/${number}` };
      this.issues.set(number, issue);
      return [201, issue];
    }
    if (path[0] === 'issues' && path.length === 2) return [200, Object.assign(this.issues.get(Number(path[1]))!, body)];
    if (path[0] === 'issues' && path[2] === 'comments') return [201, this.say(Number(path[1]), user, body.body)];
    if (path[0] === 'issues' && path[2] === 'labels') {
      const issue = (this.issues.get(Number(path[1])) ?? this.pulls.get(Number(path[1]))) as { labels?: Array<{ name: string }> };
      issue.labels = method === 'DELETE' ? (issue.labels ?? []).filter((l) => l.name !== path[3]) : [...(issue.labels ?? []), ...(body.labels as string[]).map((name) => ({ name }))];
      return [200, issue.labels];
    }
    if (at === 'git/refs') { this.branches.set(String(body.ref).replace('refs/heads/', ''), { ...this.branches.get('main')! }); return [201, {}]; }
    if (at === 'git/trees') {
      const blobs = new Map([...this.branches.values()].flatMap((f) => Object.values(f)).map((said) => [createHash('sha1').update(said).digest('hex'), said]));
      const files = { ...this.objects.get(body.base_tree)! };
      for (const f of body.tree) files[f.path] = blobs.get(f.sha)!;
      return [201, { sha: this.tree(files) }];
    }
    if (at === 'git/commits') { const sha = createHash('sha1').update(JSON.stringify([body, this.writes.length])).digest('hex'); this.objects.set(sha, this.objects.get(body.tree)!); return [201, { sha }]; }
    if (method === 'PATCH' && at.startsWith('git/refs/heads/fleet/epic-map-') && body.force === false) {
      const branch = path.slice(3).join('/');
      this.branches.set(branch, { ...this.objects.get(body.sha)! });
      this.moved.set(branch, body.sha);
      return [200, { ref: `refs/heads/${branch}` }];
    }
    if (path[0] === 'contents') { this.branches.get(body.branch)![path.slice(1).join('/')] = Buffer.from(body.content, 'base64').toString(); return [201, {}]; }
    if (at === 'pulls') {
      const number = this.next();
      this.pulls.set(number, { number, title: body.title, body: body.body, state: 'open', merged: false, draft: false, user, branch: body.head });
      return [201, this.pull(this.pulls.get(number)!)];
    }
    if (path[0] === 'pulls' && path[2] === 'reviews') {
      const n = Number(path[1]);
      const made = { id: this.writes.length, user, body: body.body, commit_id: body.commit_id, state: body.event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', submitted_at: this.now(), html_url: `https://github.example/${this.repo}/pull/${n}#r` };
      this.reviews.set(n, [...(this.reviews.get(n) ?? []), made]);
      return [200, made];
    }
    if (path[0] === 'pulls' && path[2] === 'merge') {
      if (this.sha(this.pulls.get(Number(path[1]))!.branch) !== body.sha) return [409, {}];
      this.merge(Number(path[1]));
      return [200, { merged: true, sha: this.sha('main') }];
    }
    return [404, {}];
  }

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const url = new URL(req.url ?? '/', 'http://x');
      const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const user = this.tokens.get(String(req.headers.authorization ?? '').replace('Bearer ', ''));
      const prefix = `/repos/${this.repo}`;
      if (!user || !url.pathname.startsWith(prefix)) { this.missed.push(`${req.method} ${req.url}`); return answer(user ? 404 : 401, {}); }
      const path = url.pathname.slice(prefix.length + 1).split('/').map(decodeURIComponent);
      if (req.method !== 'GET') { const [status, body] = this.write(req.method!, path, JSON.parse(raw || '{}'), user); if (status === 404) this.missed.push(`${req.method} ${req.url}`); return answer(status, body); }
      const found = this.get(path, url.searchParams);
      const page = Number(url.searchParams.get('page') ?? 1);
      return found === undefined ? answer(404, {}) : answer(200, Array.isArray(found) && page > 1 ? [] : found);
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void { this.server?.closeAllConnections(); this.server?.close(); }
}
