// Reference implementation of process/pin-pull-requests.md.
// Deterministic: no model and no jurors. GitHub reads are injected so a harness
// can supply them through access/. The pin SHA is read from the pin file at the
// pull request head, never from the pull request title, body, or comments.

import { formatMarker, readMarker } from '../../../skills/review/src/marker.ts';

export const COMMIT_SHA = /^[0-9a-f]{40}$/;
const PIN_ASSIGNMENT = /^(?:sha|commit|pin|ref)\s*[:=]\s*([0-9a-f]{40})$/i;

export interface PinSettings {
  /** Deploy repo (`owner/name`). Null turns pin routing off. */
  deployRepo: string | null;
  /** Path of the pin file in the deploy repo. Null turns pin routing off. */
  pinPath: string | null;
  /** Product source repo. The pinned commit must already be on its default branch. */
  sourceRepo: string;
  defaultBranch: string;
}

export interface ChangedFile {
  path: string;
  /** Set when the file was renamed. A rename of the pin file is an extra change. */
  previousPath?: string;
}

export interface PinCheckLookups {
  /** Pin file contents at `headSha`, or null when the file is missing. */
  readPinFile(repo: string, path: string, headSha: string): string | null;
  commitOnDefaultBranch(sourceRepo: string, defaultBranch: string, sha: string): boolean;
  requiredChecksGreen(repo: string, sha: string): boolean;
}

export type PinCheckReason =
  | 'not_deploy_repo'
  | 'pin_routing_off'
  | 'not_pin_only'
  | 'unreadable_pin'
  | 'commit_not_on_default_branch'
  | 'pinned_checks_not_green';

export interface PinCheckRecord {
  v: 1;
  pr: number;
  head_sha: string;
  repo: string;
  pin_path: string;
  pinned_sha: string;
  outcome: 'approve';
}

export type PinCheckResult =
  | { outcome: 'approve'; jurors: 0; record: PinCheckRecord }
  | { outcome: 'full-review'; jurors: 0; reason: PinCheckReason };

export type FlowRoute = 'pin-check' | 'full-round';

export interface PullRequestRef {
  repo: string;
  pr: number;
  headSha: string;
  files: ChangedFile[];
}

export interface Approval {
  identity: string;
  kind: 'pin-check' | 'jury';
  headSha: string;
  outcome: string;
  /** Repo named in the pin-check marker, when kind is pin-check. */
  markerRepo?: string;
}

export interface MergeDecision {
  merge: boolean;
  reason: string;
}

export function pinRoutingEnabled(settings: PinSettings): boolean {
  return Boolean(settings.deployRepo && settings.pinPath);
}

/** Flo sends a deploy-repo pull request to the pin check first. Everything else takes the jury. */
export function routePullRequest(repo: string, settings: PinSettings): FlowRoute {
  if (pinRoutingEnabled(settings) && repo === settings.deployRepo) return 'pin-check';
  return 'full-round';
}

/** Read a 40-hex commit SHA from pin file text. Comments and blank lines are ignored. */
export function parsePinSha(contents: string): string | null {
  const lines = contents
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*$/, '').trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  const line = lines[0]!;
  if (COMMIT_SHA.test(line)) return line;
  const assigned = PIN_ASSIGNMENT.exec(line);
  return assigned?.[1] ?? null;
}

export function isPinOnly(files: ChangedFile[], pinPath: string): boolean {
  if (files.length === 0) return false;
  return files.every((file) => file.path === pinPath && (file.previousPath === undefined || file.previousPath === pinPath));
}

export function runPinCheck(
  pr: PullRequestRef,
  settings: PinSettings,
  lookups: PinCheckLookups,
): PinCheckResult {
  if (!pinRoutingEnabled(settings) || !settings.deployRepo || !settings.pinPath) {
    return { outcome: 'full-review', jurors: 0, reason: 'pin_routing_off' };
  }
  if (pr.repo !== settings.deployRepo) {
    return { outcome: 'full-review', jurors: 0, reason: 'not_deploy_repo' };
  }
  if (!isPinOnly(pr.files, settings.pinPath)) {
    return { outcome: 'full-review', jurors: 0, reason: 'not_pin_only' };
  }
  const contents = lookups.readPinFile(pr.repo, settings.pinPath, pr.headSha);
  const pinnedSha = contents === null ? null : parsePinSha(contents);
  if (!pinnedSha) {
    return { outcome: 'full-review', jurors: 0, reason: 'unreadable_pin' };
  }
  if (!lookups.commitOnDefaultBranch(settings.sourceRepo, settings.defaultBranch, pinnedSha)) {
    return { outcome: 'full-review', jurors: 0, reason: 'commit_not_on_default_branch' };
  }
  if (!lookups.requiredChecksGreen(settings.sourceRepo, pinnedSha)) {
    return { outcome: 'full-review', jurors: 0, reason: 'pinned_checks_not_green' };
  }
  return {
    outcome: 'approve',
    jurors: 0,
    record: {
      v: 1,
      pr: pr.pr,
      head_sha: pr.headSha,
      repo: pr.repo,
      pin_path: settings.pinPath,
      pinned_sha: pinnedSha,
      outcome: 'approve',
    },
  };
}

export function formatPinCheckMarker(record: PinCheckRecord): string {
  return formatMarker('fleet-pin-check', record);
}

/** The pin-check record of a comment. Null unless it is the only fleet record and alone on the last line. */
export function parsePinCheckMarker(text: string): PinCheckRecord | null {
  const value = readMarker(text, 'fleet-pin-check');
  if (!value || value.outcome !== 'approve') return null;
  if (typeof value.head_sha !== 'string' || !COMMIT_SHA.test(value.head_sha)) return null;
  if (typeof value.pinned_sha !== 'string' || !COMMIT_SHA.test(value.pinned_sha)) return null;
  if (!Number.isInteger(value.pr) || (value.pr as number) < 1) return null;
  if (typeof value.repo !== 'string' || typeof value.pin_path !== 'string') return null;
  return value as unknown as PinCheckRecord;
}

/**
 * Merge gate for a pin-check approval. A jury approval is accepted only as the
 * full-round path; this function does not implement the jury verdict marker.
 */
export function decideMerge(input: {
  repo: string;
  headSha: string;
  authorIdentity: string;
  approval: Approval | null;
  requiredChecksGreen: boolean;
  settings: PinSettings;
}): MergeDecision {
  if (!input.approval) return { merge: false, reason: 'no_approval' };
  if (input.approval.identity === input.authorIdentity) return { merge: false, reason: 'author_cannot_approve' };
  if (input.approval.headSha !== input.headSha) return { merge: false, reason: 'head_moved' };
  if (!input.requiredChecksGreen) return { merge: false, reason: 'checks_not_green' };

  if (input.approval.kind === 'pin-check') {
    if (!pinRoutingEnabled(input.settings) || input.repo !== input.settings.deployRepo) {
      return { merge: false, reason: 'pin_approval_outside_deploy_repo' };
    }
    if (input.approval.outcome !== 'approve') return { merge: false, reason: 'pin_check_not_approve' };
    if (input.approval.markerRepo && input.approval.markerRepo !== input.repo) {
      return { merge: false, reason: 'pin_marker_repo_mismatch' };
    }
    return { merge: true, reason: 'pin_check_approval' };
  }

  if (input.approval.kind === 'jury' && input.approval.outcome === 'approve') {
    return { merge: true, reason: 'jury_approval' };
  }
  return { merge: false, reason: 'approval_not_accepted' };
}

export interface FlowHandleResult {
  route: FlowRoute;
  pinCheck: PinCheckResult | null;
  startFullRound: boolean;
  jurorsStarted: 0;
  merge: MergeDecision;
}

/**
 * Flo's handling of one pull request event: pin check first in the deploy repo,
 * otherwise the full jury round. A mixed pin pull request never merges on the pin check.
 */
export function flowHandlePullRequest(input: {
  pr: PullRequestRef;
  settings: PinSettings;
  lookups: PinCheckLookups;
  authorIdentity: string;
  reviewerIdentity: string;
  headChecksGreen: boolean;
}): FlowHandleResult {
  const route = routePullRequest(input.pr.repo, input.settings);
  if (route === 'full-round') {
    return {
      route,
      pinCheck: null,
      startFullRound: true,
      jurorsStarted: 0,
      merge: { merge: false, reason: 'awaiting_full_round' },
    };
  }

  const pinCheck = runPinCheck(input.pr, input.settings, input.lookups);
  if (pinCheck.outcome !== 'approve') {
    return {
      route: 'pin-check',
      pinCheck,
      startFullRound: true,
      jurorsStarted: 0,
      merge: { merge: false, reason: 'full_round_required' },
    };
  }

  const merge = decideMerge({
    repo: input.pr.repo,
    headSha: input.pr.headSha,
    authorIdentity: input.authorIdentity,
    approval: {
      identity: input.reviewerIdentity,
      kind: 'pin-check',
      headSha: pinCheck.record.head_sha,
      outcome: pinCheck.record.outcome,
      markerRepo: pinCheck.record.repo,
    },
    requiredChecksGreen: input.headChecksGreen,
    settings: input.settings,
  });

  return {
    route: 'pin-check',
    pinCheck,
    startFullRound: false,
    jurorsStarted: 0,
    merge,
  };
}
