// The merge gate of process/quality-dial.md, decided from what GitHub says and not from what the caller says.
// The caller names a pull request. The author, the approval and who gave it, the head, the required checks and the
// changed files are read from GitHub with a token from access/ (TokenBroker). The settings come from sdlc.yaml on the
// repo's default branch, never from the pull request.
//
// The packaged board-ops skill runs the Python twin, skills/board-ops/merge_gate.py. Both run the shared cases in
// skills/board-ops/tests/fixtures/merge_gate.json (skills/review/test/python-parity.test.ts).

import { parse } from 'yaml';
import { defaultGitHubFetch, githubJson, type GitHubFetch } from '../../../access/http.ts';
import type { FleetIdentity, TokenBroker } from '../../../access/interface.ts';
import { parseMarker } from '../../../skills/review/src/gate.ts';
import { parsePinCheckMarker, runPinCheck, type ChangedFile, type PinCheckResult, type PinSettings } from './pin.ts';

export type GitHubGet = (path: string) => Promise<{ status: number; body: unknown }>;

/** Why nothing could be decided. The pull request is held. */
export class GateReadError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** GitHub reads for one identity, each with a token scoped to the one repo the path names. */
export function brokerReader(broker: TokenBroker, identity: FleetIdentity, fetchFn: GitHubFetch = defaultGitHubFetch, apiBase = 'https://api.github.com'): GitHubGet {
  const tokens = new Map<string, Promise<string>>();
  return async (path) => {
    const repo = /^\/repos\/([^/]+\/[^/?]+)/.exec(path)?.[1];
    if (!repo) throw new GateReadError('input_invalid', `${path} names no repo`);
    if (!tokens.has(repo)) {
      tokens.set(repo, broker.tokenFor(identity, [repo], { contents: 'read', pull_requests: 'read', issues: 'read', checks: 'read', statuses: 'read' }).then((t) => t.token));
    }
    return githubJson(fetchFn, `${apiBase}${path}`, { token: await tokens.get(repo)! });
  };
}

export interface RepoGateSettings extends PinSettings {
  reviewerLogin: string | null;
  requiredChecks: string[];
}

export interface RequiredCheck { context: string; app_id: number | null }

export interface MergeGateDecision {
  merge: boolean;
  reason: string;
  /** Merge exactly this head (GitHub's `sha` parameter). */
  head_sha: string;
  approved_by?: string;
  not_green?: string[];
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.map(rec) : []);
const sameLogin = (a: string, b: string) => a !== '' && a.toLowerCase() === b.toLowerCase();
const MAX_PAGES = 30;
const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/;

async function read(get: GitHubGet, path: string, missing?: number[]): Promise<unknown> {
  const { status, body } = await get(path);
  if (status === 200) return body;
  if (missing?.includes(status)) return null;
  throw new GateReadError('github_failed', `GitHub answered ${status} for ${path.split('?')[0]}`);
}

async function readAll(get: GitHubGet, path: string, key?: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await read(get, `${path}?per_page=100&page=${page}`);
    const items = key ? rec(body)[key] : body;
    if (!Array.isArray(items)) throw new GateReadError('github_failed', `GitHub's answer for ${path} is not a list`);
    out.push(...items.map(rec));
    if (items.length < 100) return out;
  }
  throw new GateReadError('incomplete_read', `${path} has more than ${MAX_PAGES * 100} entries`);
}

/** Gate settings of a repo: sdlc.yaml on its default branch. */
export async function readGateSettings(get: GitHubGet, repo: string, defaultBranch: string): Promise<RepoGateSettings> {
  const file = rec(await read(get, `/repos/${repo}/contents/sdlc.yaml?ref=${encodeURIComponent(defaultBranch)}`, [404]));
  let doc: Rec = {};
  if (typeof file.content === 'string') {
    try {
      doc = rec(parse(Buffer.from(file.content, 'base64').toString('utf8')));
    } catch {
      throw new GateReadError('settings_unreadable', `sdlc.yaml on ${repo} is not valid YAML`);
    }
  }
  const review = rec(doc.review);
  const deploy = rec(doc.deploy);
  return {
    reviewerLogin: str(review.reviewer_login) || null,
    requiredChecks: Array.isArray(doc.required_checks) ? doc.required_checks.map(String) : [],
    deployRepo: str(deploy.repo) || null,
    pinPath: str(deploy.pin_path) || null,
    sourceRepo: str(deploy.source_repo),
    defaultBranch: str(deploy.source_branch),
  };
}

const PASSED = ['success', 'neutral', 'skipped'];

/**
 * Names of the checks that keep `sha` from being green, empty when it is green. Required are the checks named by
 * branch protection, by rulesets and by sdlc.yaml. When none is named, or the rulesets cannot be read, every check on
 * the commit has to pass and there has to be at least one.
 */
export async function checksNotGreen(get: GitHubGet, repo: string, branch: string, sha: string, named: string[]): Promise<string[]> {
  const ref = encodeURIComponent(branch);
  const protection = rec(rec(rec(await read(get, `/repos/${repo}/branches/${ref}`)).protection).required_status_checks);
  const rules = await read(get, `/repos/${repo}/rules/branches/${ref}`, [403, 404]);
  const required: RequiredCheck[] = named.map((context) => ({ context, app_id: null }));
  const add = (context: unknown, app: unknown) => {
    if (typeof context === 'string' && context) required.push({ context, app_id: typeof app === 'number' && app > 0 ? app : null });
  };
  for (const c of list(protection.checks)) add(c.context, c.app_id);
  for (const c of Array.isArray(protection.contexts) ? protection.contexts : []) add(c, null);
  for (const rule of list(rules).filter((r) => r.type === 'required_status_checks')) {
    for (const c of list(rec(rule.parameters).required_status_checks)) add(c.context, c.integration_id);
  }

  const runs = (await readAll(get, `/repos/${repo}/commits/${sha}/check-runs`, 'check_runs')).map((r) => ({
    name: str(r.name), app: rec(r.app).id, ok: r.status === 'completed' && PASSED.includes(str(r.conclusion)),
  }));
  const statuses = (await readAll(get, `/repos/${repo}/commits/${sha}/status`, 'statuses')).map((s) => ({ name: str(s.context), app: null, ok: s.state === 'success' }));
  const all = [...runs, ...statuses];

  const bad = new Set<string>();
  for (const need of required) {
    // A commit status does not say which app wrote it, so it cannot meet a requirement that names an app.
    const found = all.filter((c) => c.name === need.context && (need.app_id === null || c.app === need.app_id));
    if (found.length === 0 || found.some((c) => !c.ok)) bad.add(need.context);
  }
  if (required.length === 0 || rules === null) {
    if (all.length === 0) bad.add('(no checks reported)');
    for (const c of all) if (!c.ok) bad.add(c.name);
  }
  return [...bad].sort();
}

interface PullFacts { number: number; repo: string; state: string; draft: boolean; head: string; base: string; author: string; defaultBranch: string; changedFiles: number }

async function readPull(get: GitHubGet, repo: string, pr: number): Promise<PullFacts> {
  if (!REPO.test(repo) || !Number.isInteger(pr) || pr < 1) throw new GateReadError('input_invalid', 'repo must be owner/name and pr a number');
  const p = rec(await read(get, `/repos/${repo}/pulls/${pr}`));
  const facts = {
    number: pr, repo, state: str(p.state), draft: p.draft === true, head: str(rec(p.head).sha), base: str(rec(p.base).ref),
    author: str(rec(p.user).login), defaultBranch: str(rec(rec(p.base).repo).default_branch), changedFiles: Number(p.changed_files),
  };
  if (!facts.head || !facts.base || !facts.author || !facts.defaultBranch) throw new GateReadError('github_failed', `GitHub's answer for ${repo}#${pr} is incomplete`);
  return facts;
}

/** GitHub lists files and reviews for the head of the moment, so a head that moved while reading voids the answer. */
async function assertSameHead(get: GitHubGet, pull: PullFacts): Promise<void> {
  if ((await readPull(get, pull.repo, pull.number)).head !== pull.head) throw new GateReadError('head_moved', 'the head changed while the pull request was read');
}

async function pinCheck(get: GitHubGet, pull: PullFacts, settings: RepoGateSettings): Promise<PinCheckResult> {
  const pr = { repo: pull.repo, pr: pull.number, headSha: pull.head, files: [] as ChangedFile[] };
  const enabled = settings.deployRepo !== null && settings.pinPath !== null && settings.sourceRepo !== '';
  const pin: PinSettings = enabled ? settings : { ...settings, deployRepo: null };
  if (!enabled || !sameLogin(pull.repo, settings.deployRepo!)) return runPinCheck(pr, pin, NO_LOOKUPS);
  pin.deployRepo = pull.repo;
  const files = await readAll(get, `/repos/${pull.repo}/pulls/${pull.number}/files`);
  if (files.length !== pull.changedFiles) throw new GateReadError('incomplete_diff', 'GitHub did not list every changed file');
  pr.files = files.map((f) => ({ path: str(f.filename), ...(typeof f.previous_filename === 'string' ? { previousPath: f.previous_filename } : {}) }));

  // Ask GitHub for one fact at a time and stop at the first miss.
  const known: { pin: string | null; onBranch: boolean; green: boolean } = { pin: null, onBranch: false, green: false };
  const lookups = { readPinFile: () => known.pin, commitOnDefaultBranch: () => known.onBranch, requiredChecksGreen: () => known.green };
  let result = runPinCheck(pr, pin, lookups);
  if (result.outcome === 'approve' || result.reason !== 'unreadable_pin') return result;
  const path = settings.pinPath!.split('/').map(encodeURIComponent).join('/');
  const file = rec(await read(get, `/repos/${pull.repo}/contents/${path}?ref=${pull.head}`, [404]));
  known.pin = typeof file.content === 'string' ? Buffer.from(file.content, 'base64').toString('utf8') : null;
  known.onBranch = known.green = true;
  result = runPinCheck(pr, pin, lookups);
  if (result.outcome !== 'approve') return result;
  const sha = result.record.pinned_sha;
  const source = settings.sourceRepo;
  if (!REPO.test(source)) throw new GateReadError('settings_unreadable', 'deploy.source_repo must be owner/name');
  pin.defaultBranch = settings.defaultBranch || str(rec(await read(get, `/repos/${source}`)).default_branch);
  const compared = rec(await read(get, `/repos/${source}/compare/${sha}...${encodeURIComponent(pin.defaultBranch)}`, [404]));
  known.onBranch = compared.status === 'ahead' || compared.status === 'identical';
  if (known.onBranch) known.green = (await checksNotGreen(get, source, pin.defaultBranch, sha, [])).length === 0;
  return runPinCheck(pr, pin, lookups);
}

const NO_LOOKUPS = { readPinFile: () => null, commitOnDefaultBranch: () => false, requiredChecksGreen: () => false };

/** Rev's pin check of one pull request, from GitHub's own facts. */
export async function runPinCheckOnGitHub(get: GitHubGet, repo: string, pr: number): Promise<PinCheckResult> {
  const pull = await readPull(get, repo, pr);
  const result = await pinCheck(get, pull, await readGateSettings(get, repo, pull.defaultBranch));
  await assertSameHead(get, pull);
  return result;
}

/** A person's decision on the late blockers of a pull request: the first line of a comment (process/severity-rubric.md). */
const LATE_DECISION = /^[ \t]*late blockers?:[ \t]*(accept|fix)(?![A-Za-z0-9_-])/i;

/**
 * Why a late blocker holds the pull request, or null. Every record Rev posted here counts, whatever its head: each late
 * blocker needs a person's comment written after the record that first named it and before the approval. "fix" also needs
 * a new head. The person may write to the repo, and is neither the author nor the reviewer.
 */
async function lateBlockerHold(get: GitHubGet, pull: PullFacts, reviewer: string, posted: Array<{ at: string; text: string }>, comments: Rec[], approvedAt: string): Promise<string | null> {
  const first = new Map<string, { at: string; head: string }>();
  for (const p of [...posted].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    const record = parseMarker(p.text) as unknown as Rec | null;
    if (!record || record.pr !== pull.number || !Array.isArray(record.late_blocker_ids)) continue;
    for (const id of record.late_blocker_ids.map(String)) if (!first.has(id)) first.set(id, { at: p.at, head: str(record.head_sha) });
  }
  if (!first.size) return null;
  const allowed = new Map<string, boolean>();
  const decisions: Array<{ at: string; fix: boolean }> = [];
  for (const c of comments) {
    const said = LATE_DECISION.exec(str(c.body));
    const who = str(rec(c.user).login);
    if (!said || !who || rec(c.user).type !== 'User' || c.performed_via_github_app || sameLogin(who, pull.author) || sameLogin(who, reviewer)) continue;
    if (!allowed.has(who)) {
      const access = rec(await read(get, `/repos/${pull.repo}/collaborators/${encodeURIComponent(who)}/permission`, [404]));
      allowed.set(who, ['admin', 'write'].includes(str(access.permission)));
    }
    if (allowed.get(who)) decisions.push({ at: str(c.created_at), fix: said[1]!.toLowerCase() === 'fix' });
  }
  for (const { at, head } of first.values()) {
    const decision = decisions.filter((d) => d.at > at && d.at < approvedAt).sort((a, b) => (a.at < b.at ? -1 : 1)).at(-1);
    if (!decision) return 'late_blocker_needs_a_person';
    if (decision.fix && head === pull.head) return 'late_blocker_to_fix';
  }
  return null;
}

const VERDICT_LIKE = /<!--[ \t\n\r\f\v]*fleet-verdict/i;

/** May Flo merge this pull request now? `reviewerLogin` (instance setting) wins over sdlc.yaml's review.reviewer_login. */
export async function runMergeGate(get: GitHubGet, input: { repo: string; pr: number; reviewerLogin?: string }): Promise<MergeGateDecision> {
  const pull = await readPull(get, input.repo, input.pr);
  const hold = (reason: string, extra: Partial<MergeGateDecision> = {}): MergeGateDecision => ({ merge: false, reason, head_sha: pull.head, ...extra });
  if (pull.state !== 'open') return hold('pull_request_not_open');
  if (pull.draft) return hold('pull_request_is_draft');
  const settings = await readGateSettings(get, pull.repo, pull.defaultBranch);
  const reviewer = input.reviewerLogin || settings.reviewerLogin;
  if (!reviewer) return hold('reviewer_identity_not_configured');
  if (sameLogin(reviewer, pull.author)) return hold('author_cannot_approve');

  const reviews = (await readAll(get, `/repos/${pull.repo}/pulls/${pull.number}/reviews`)).filter((r) => sameLogin(str(rec(r.user).login), reviewer));
  const latest = reviews.filter((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(str(r.state))).at(-1);
  if (!latest) return hold('no_approval');
  if (latest.state !== 'APPROVED') return hold('approval_withdrawn');
  if (latest.commit_id !== pull.head) return hold('head_moved');

  const text = str(latest.body);
  const verdict = parseMarker(text);
  const pin = parsePinCheckMarker(text);
  const record = verdict ?? pin;
  if (!record) return hold('approval_has_no_verdict_record');
  if (record.pr !== pull.number) return hold('record_for_another_pull_request');
  if (record.head_sha !== pull.head) return hold('record_for_another_head');
  if (verdict && (verdict.outcome !== 'approve' || (verdict.kind !== 'no_findings' && verdict.kind !== 'tally'))) return hold('verdict_is_not_approve');

  if (verdict && typeof verdict.late_blockers === 'number' && verdict.late_blockers > 0) return hold('late_blocker_needs_a_person');

  // A verdict Rev posted after the approval, for the same head, replaces it.
  const everyComment = await readAll(get, `/repos/${pull.repo}/issues/${pull.number}/comments`);
  const posted = [
    ...reviews.filter((r) => r !== latest).map((r) => ({ at: str(r.submitted_at), text: str(r.body) })),
    ...everyComment.filter((c) => sameLogin(str(rec(c.user).login), reviewer)).map((c) => ({ at: str(c.updated_at), text: str(c.body) })),
  ];
  const later = posted.filter((c) => c.at >= str(latest.submitted_at) && VERDICT_LIKE.test(c.text));
  for (const c of later) {
    const other = parseMarker(c.text);
    if (!other) return hold('later_verdict_unreadable');
    if (other.pr === pull.number && other.head_sha === pull.head && other.outcome !== 'approve') return hold('replaced_by_later_verdict');
  }

  const approvedAt = str(latest.submitted_at);
  const late = await lateBlockerHold(get, pull, reviewer, [...posted, { at: approvedAt, text }], everyComment, approvedAt);
  if (late) return hold(late);

  const not_green = await checksNotGreen(get, pull.repo, pull.base, pull.head, settings.requiredChecks);
  if (not_green.length) return hold('checks_not_green', { not_green });
  if (pin) {
    const again = await pinCheck(get, pull, settings);
    if (again.outcome !== 'approve') return hold(again.reason === 'not_deploy_repo' || again.reason === 'pin_routing_off' ? 'pin_approval_outside_deploy_repo' : `pin_check_${again.reason}`);
    const same = pin.pinned_sha === again.record.pinned_sha && pin.pin_path === again.record.pin_path && sameLogin(pin.repo, pull.repo);
    if (!same) return hold('pin_record_mismatch');
  }
  await assertSameHead(get, pull);
  return { merge: true, reason: pin ? 'pin_check_approval' : 'jury_approval', head_sha: pull.head, approved_by: str(rec(latest.user).login) };
}
