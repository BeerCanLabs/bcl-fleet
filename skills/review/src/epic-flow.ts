/**
 * Flo asks Rev for an epic review once the epic passes the rest of its readiness check,
 * sends surviving findings to Archie, and after a clean round passes the epic to the team.
 * One review is asked for each distinct epic text. A redelivered event does nothing new.
 */
import { runEpicRound, type EpicJurorRuntime, type EpicRoundResult, type EpicReviewRecord } from './epic-round.ts';
import { hashTicketText } from './ticket.ts';
import type { MergedFinding, ReviewConfig } from './types.ts';

export interface EpicFlowState {
  epic: number;
  requested_for: string | null;
  send_backs: number;
  round: number;
  previous_text: string | null;
  previous_kept: MergedFinding[];
  last_result: EpicRoundResult | null;
  held_for_human: boolean;
  awaiting_approval: boolean;
}

export interface EpicFlowInput {
  repo: string;
  epic: number;
  epic_text: string;
  map_text: string;
  ready_for_review: boolean;
  readiness_errors?: string[];
  config: ReviewConfig;
  config_version: number;
}

export type EpicFlowAction =
  | { action: 'not_ready'; errors: string[] }
  | { action: 'noop'; reason: string }
  | { action: 'send_back'; findings: MergedFinding[]; result: EpicRoundResult }
  | { action: 'pass_to_approval'; result: EpicRoundResult; record: EpicReviewRecord }
  | { action: 'needs_human'; result: EpicRoundResult }
  | { action: 'review_error'; result: EpicRoundResult };

export function emptyEpicFlow(epic: number): EpicFlowState {
  return {
    epic,
    requested_for: null,
    send_backs: 0,
    round: 0,
    previous_text: null,
    previous_kept: [],
    last_result: null,
    held_for_human: false,
    awaiting_approval: false,
  };
}

export async function handleEpicReview(
  state: EpicFlowState,
  input: EpicFlowInput,
  runtime: EpicJurorRuntime,
): Promise<{ state: EpicFlowState; decision: EpicFlowAction }> {
  if (!input.ready_for_review) {
    return { state, decision: { action: 'not_ready', errors: input.readiness_errors ?? ['epic is not ready for review'] } };
  }
  if (state.held_for_human) {
    return { state, decision: { action: 'noop', reason: 'epic is held for a person' } };
  }

  const text_sha256 = hashTicketText(input.epic_text);
  if (state.awaiting_approval && state.requested_for === text_sha256) {
    return { state, decision: { action: 'noop', reason: 'clean review already passed this text to the team' } };
  }
  if (state.requested_for === text_sha256 && state.last_result && state.last_result.outcome !== 'review_error') {
    return { state, decision: { action: 'noop', reason: 'review already ran for this text' } };
  }

  const round = state.round + 1;
  const result = await runEpicRound({
    repo: input.repo,
    epic: input.epic,
    epic_text: input.epic_text,
    map_text: input.map_text,
    round,
    prior_send_backs: state.send_backs,
    config: input.config,
    config_version: input.config_version,
    previous_text: state.previous_text ?? undefined,
    previous_kept: state.previous_kept,
    ready_for_review: true,
    current_text: input.epic_text,
  }, runtime);

  const next: EpicFlowState = {
    ...state,
    requested_for: text_sha256,
    round,
    previous_text: input.epic_text,
    last_result: result,
  };

  if (result.outcome === 'send_back') {
    next.send_backs = result.send_backs;
    next.previous_kept = result.kept;
    next.awaiting_approval = false;
    return { state: next, decision: { action: 'send_back', findings: result.kept, result } };
  }
  if (result.outcome === 'needs_human') {
    next.send_backs = result.send_backs;
    next.previous_kept = result.kept;
    next.held_for_human = true;
    return { state: next, decision: { action: 'needs_human', result } };
  }
  if (result.outcome === 'pass_to_approval') {
    next.awaiting_approval = true;
    next.previous_kept = [];
    return { state: next, decision: { action: 'pass_to_approval', result, record: result.review } };
  }
  next.requested_for = null;
  next.send_backs = result.send_backs;
  if (result.outcome === 'review_error' && next.send_backs >= input.config.max_retry_loops) {
    next.held_for_human = true;
    return { state: next, decision: { action: 'needs_human', result } };
  }
  return { state: next, decision: { action: 'review_error', result } };
}
