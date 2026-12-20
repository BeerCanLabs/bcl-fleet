// Counted GitHub surface used by single-repo fleet paths. Every call names one repo.
// A path that loops over the fleet shows up as a call count that grows with fleet size.

export interface GitHubCall {
  method: string;
  repo: string;
}

export interface PullSummary {
  number: number;
  head_sha: string;
  title: string;
}

export interface IssueSummary {
  number: number;
  title: string;
  body: string;
}

export interface FleetGitHub {
  getIssue(repo: string, issue: number): Promise<IssueSummary>;
  getPull(repo: string, pr: number): Promise<PullSummary>;
  getPullDiff(repo: string, pr: number): Promise<string>;
  getFile(repo: string, path: string): Promise<string | null>;
  listOpenPulls(repo: string, limit: number): Promise<PullSummary[]>;
  listChecks(repo: string, sha: string): Promise<{ sha: string; green: boolean }>;
  patchIssue(repo: string, issue: number, patch: { assignees?: string[]; labels?: string[] }): Promise<void>;
  postReview(repo: string, pr: number, body: { event: 'APPROVE' | 'COMMENT'; body: string; sha: string }): Promise<void>;
}

export class GitHubCallLog {
  readonly calls: GitHubCall[] = [];

  record(method: string, repo: string): void {
    this.calls.push({ method, repo });
  }

  get count(): number {
    return this.calls.length;
  }

  reposTouched(): string[] {
    return [...new Set(this.calls.map((c) => c.repo.toLowerCase()))];
  }
}

/** In-memory GitHub used by tests and the call-budget harness. Records every call. */
export class MemoryGitHub implements FleetGitHub {
  readonly log: GitHubCallLog;
  private issues = new Map<string, IssueSummary>();
  private pulls = new Map<string, PullSummary & { diff: string }>();
  private files = new Map<string, string>();
  private checks = new Map<string, boolean>();

  constructor(log = new GitHubCallLog()) {
    this.log = log;
  }

  seedIssue(repo: string, issue: IssueSummary): void {
    this.issues.set(key(repo, issue.number), issue);
  }

  seedPull(repo: string, pull: PullSummary, diff: string): void {
    this.pulls.set(key(repo, pull.number), { ...pull, diff });
  }

  seedFile(repo: string, path: string, contents: string): void {
    this.files.set(`${repo.toLowerCase()}:${path}`, contents);
  }

  seedChecks(repo: string, sha: string, green: boolean): void {
    this.checks.set(`${repo.toLowerCase()}:${sha}`, green);
  }

  async getIssue(repo: string, issue: number): Promise<IssueSummary> {
    this.log.record('getIssue', repo);
    const found = this.issues.get(key(repo, issue));
    if (!found) throw new Error(`issue_not_found: ${repo}#${issue}`);
    return found;
  }

  async getPull(repo: string, pr: number): Promise<PullSummary> {
    this.log.record('getPull', repo);
    const found = this.pulls.get(key(repo, pr));
    if (!found) throw new Error(`pull_not_found: ${repo}#${pr}`);
    return { number: found.number, head_sha: found.head_sha, title: found.title };
  }

  async getPullDiff(repo: string, pr: number): Promise<string> {
    this.log.record('getPullDiff', repo);
    const found = this.pulls.get(key(repo, pr));
    if (!found) throw new Error(`pull_not_found: ${repo}#${pr}`);
    return found.diff;
  }

  async getFile(repo: string, path: string): Promise<string | null> {
    this.log.record('getFile', repo);
    return this.files.get(`${repo.toLowerCase()}:${path}`) ?? null;
  }

  async listOpenPulls(repo: string, limit: number): Promise<PullSummary[]> {
    this.log.record('listOpenPulls', repo);
    const prefix = `${repo.toLowerCase()}#`;
    const out: PullSummary[] = [];
    for (const [k, p] of this.pulls) {
      if (!k.startsWith(prefix)) continue;
      out.push({ number: p.number, head_sha: p.head_sha, title: p.title });
      if (out.length >= limit) break;
    }
    return out;
  }

  async listChecks(repo: string, sha: string): Promise<{ sha: string; green: boolean }> {
    this.log.record('listChecks', repo);
    return { sha, green: this.checks.get(`${repo.toLowerCase()}:${sha}`) ?? false };
  }

  async patchIssue(repo: string, issue: number, _patch: { assignees?: string[]; labels?: string[] }): Promise<void> {
    this.log.record('patchIssue', repo);
    if (!this.issues.get(key(repo, issue))) throw new Error(`issue_not_found: ${repo}#${issue}`);
  }

  async postReview(repo: string, pr: number, _body: { event: 'APPROVE' | 'COMMENT'; body: string; sha: string }): Promise<void> {
    this.log.record('postReview', repo);
    if (!this.pulls.get(key(repo, pr))) throw new Error(`pull_not_found: ${repo}#${pr}`);
  }
}

function key(repo: string, n: number): string {
  return `${repo.toLowerCase()}#${n}`;
}
