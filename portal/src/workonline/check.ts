// Work-online checker (process/work-online.md). Pure functions over a GitHub snapshot.
// A local folder is never an input: resume reads issues, pull requests, branches and handoff notes.

export type ItemState = 'not_ready' | 'ready' | 'in_progress' | 'in_review' | 'done';

export interface Handoff {
  done: string;
  next: string;
  branch: string;
}

export interface PullSnapshot {
  number: number;
  draft: boolean;
  state: 'open' | 'closed' | 'merged';
  body: string;
  head: string;
  sendBack?: boolean;
}

export interface ItemSnapshot {
  number: number;
  kind: 'epic' | 'story' | 'phase';
  title: string;
  body: string;
  labels: string[];
  ready: boolean;
  assigned: boolean;
  branch: string | null;
  branchPushed: boolean;
  done: boolean;
  pull: PullSnapshot | null;
}

export interface RunSnapshot {
  repo: string;
  remote: string | null;
  canPush: boolean;
  items: ItemSnapshot[];
}

export interface PushDecision {
  ok: boolean;
  action: 'continue' | 'stop_and_ask';
  reason?: string;
  code?: 'push_unavailable';
}

export interface ResumeItem {
  number: number;
  state: ItemState;
  handoff: Handoff;
  next: string;
  branch: string;
}

const HANDOFF = {
  done: /^\*\*Done:\*\*\s*(.+)$/im,
  next: /^\*\*Next:\*\*\s*(.+)$/im,
  branch: /^\*\*Branch:\*\*\s*(.+)$/im,
};

export function parseHandoff(text: string): Handoff | null {
  const done = HANDOFF.done.exec(text)?.[1]?.trim();
  const next = HANDOFF.next.exec(text)?.[1]?.trim();
  const branch = HANDOFF.branch.exec(text)?.[1]?.trim();
  if (!done || !next || !branch) return null;
  if (done.startsWith('<') || next.startsWith('<') || branch.startsWith('<')) return null;
  return { done, next, branch };
}

export function realState(item: ItemSnapshot): ItemState {
  if (item.done || item.pull?.state === 'merged') return 'done';
  // A draft pull request on the first push is still implementation, not the review loop.
  if (item.pull && item.pull.state === 'open' && !item.pull.draft) return 'in_review';
  if (item.assigned && item.branchPushed && item.branch) return 'in_progress';
  if (item.ready) return 'ready';
  return 'not_ready';
}

export function requirePush(remote: string | null | undefined, canPush: boolean): PushDecision {
  if (!remote) {
    return { ok: false, action: 'stop_and_ask', reason: 'there is no remote to push to', code: 'push_unavailable' };
  }
  if (!canPush) {
    return { ok: false, action: 'stop_and_ask', reason: 'this identity cannot push', code: 'push_unavailable' };
  }
  return { ok: true, action: 'continue' };
}

function itemHandoff(item: ItemSnapshot): Handoff | null {
  return parseHandoff(item.body) ?? (item.pull ? parseHandoff(item.pull.body) : null);
}

export function resumeFromGitHub(snapshot: RunSnapshot): {
  ok: boolean;
  errors: string[];
  items: ResumeItem[];
} {
  const errors: string[] = [];
  const items: ResumeItem[] = [];
  for (const item of snapshot.items) {
    const handoff = itemHandoff(item);
    if (!handoff) {
      errors.push(`#${item.number}: issue or pull request does not say what is done, what is next and where the branch is`);
      continue;
    }
    const actualBranch = item.branchPushed && item.branch ? item.branch : 'none';
    if (handoff.branch !== actualBranch && !(handoff.branch === 'none' && actualBranch === 'none')) {
      errors.push(`#${item.number}: handoff names branch ${handoff.branch} but GitHub has ${actualBranch}`);
      continue;
    }
    if (item.pull && item.branch && item.pull.head !== item.branch) {
      errors.push(`#${item.number}: pull request head ${item.pull.head} does not match branch ${item.branch}`);
      continue;
    }
    items.push({
      number: item.number,
      state: realState(item),
      handoff,
      next: handoff.next,
      branch: handoff.branch,
    });
  }
  return { ok: errors.length === 0, errors, items };
}

export function checkRun(snapshot: RunSnapshot): {
  ok: boolean;
  push: PushDecision;
  resume: { ok: boolean; errors: string[]; items: ResumeItem[] };
} {
  const push = requirePush(snapshot.remote, snapshot.canPush);
  const resume = resumeFromGitHub(snapshot);
  return { ok: push.ok && resume.ok, push, resume };
}

function flatten(text: string): string {
  return text.replace(/\s+/g, ' ');
}

export function docsStateRules(files: Record<string, string>): string[] {
  const errors: string[] = [];
  const work = flatten(files['process/work-online.md'] ?? '');
  const hard = flatten(files['process/hard-rules.md'] ?? '');
  const required: Array<[string, string]> = [
    ['Committed means pushed', work],
    ['draft pull request on the first push', work],
    ['Issues are the backlog', work],
    ['readable by the product team', work],
    ['what is done, what is next and where the branch is', work],
    ['stop and ask', work],
    ['Never fall back to local-only', work],
    ['Work happens online', hard],
  ];
  for (const [phrase, text] of required) {
    if (!text.includes(phrase)) errors.push(`process docs missing: ${phrase}`);
  }
  return errors;
}
