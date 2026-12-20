// Single-PR and single-story fleet paths. Each path names one repo from the event
// and never lists or reads any other fleet repo.

import { reviewPlan } from '../config/review-plan.ts';
import type { FleetGitHub } from './github.ts';
import type { RepoSettingsResolver } from './settings.ts';

export class RepoNotRegisteredError extends Error {
  readonly code = 'repo_not_registered';
  constructor(repo: string) {
    super(`repo_not_registered: ${repo}`);
  }
}

export class EventScopeError extends Error {
  readonly code = 'event_scope';
  constructor(message: string) {
    super(`event_scope: ${message}`);
  }
}

export interface StoryStartResult {
  productId: string;
  repo: string;
  issue: number;
  configVersion: number;
}

export interface ReviewRoundResult {
  productId: string;
  repo: string;
  pr: number;
  head_sha: string;
  configVersion: number;
  plan: ReturnType<typeof reviewPlan>;
  checksGreen: boolean;
}

export async function storyStart(
  settings: RepoSettingsResolver,
  github: FleetGitHub,
  event: { repo?: string; issue?: number },
): Promise<StoryStartResult> {
  const repo = requireRepo(event.repo);
  if (!event.issue) throw new EventScopeError('story-ready needs issue');
  const resolved = await settings.settingsForRepo(repo);
  if (!resolved) throw new RepoNotRegisteredError(repo);
  await github.getIssue(repo, event.issue);
  await github.patchIssue(repo, event.issue, { labels: ['in-progress'] });
  return { productId: resolved.productId, repo, issue: event.issue, configVersion: resolved.configVersion };
}

export async function reviewRound(
  settings: RepoSettingsResolver,
  github: FleetGitHub,
  event: { repo?: string; pr?: number; issue?: number },
): Promise<ReviewRoundResult> {
  const repo = requireRepo(event.repo);
  if (!event.pr) throw new EventScopeError('review-requested needs pr');
  const resolved = await settings.settingsForRepo(repo);
  if (!resolved) throw new RepoNotRegisteredError(repo);
  const pull = await github.getPull(repo, event.pr);
  const diff = await github.getPullDiff(repo, event.pr);
  const plan = reviewPlan(resolved.resolved.config, { bytes: Buffer.byteLength(diff, 'utf8') });
  const jurors = plan.mode === 'jury' ? plan.jurors : 0;
  for (let i = 0; i < jurors; i++) await github.getPullDiff(repo, event.pr);
  if (event.issue) await github.getIssue(repo, event.issue);
  else await github.getIssue(repo, event.pr);
  const checks = await github.listChecks(repo, pull.head_sha);
  await github.postReview(repo, event.pr, {
    event: checks.green && plan.mode !== 'needs-split' ? 'APPROVE' : 'COMMENT',
    body: `review round for ${repo}#${event.pr} config v${resolved.configVersion}`,
    sha: pull.head_sha,
  });
  return {
    productId: resolved.productId,
    repo,
    pr: event.pr,
    head_sha: pull.head_sha,
    configVersion: resolved.configVersion,
    plan,
    checksGreen: checks.green,
  };
}

function requireRepo(repo: string | undefined): string {
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) throw new EventScopeError('event must name one repo as owner/name');
  return repo;
}
