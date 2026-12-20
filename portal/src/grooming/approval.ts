// Post a grooming decision only after the person's explicit instruction (process/grooming.md).
// Counting whether the comment is from a required role is the approve slice; this module only writes the comment.

import { assertNoSecrets } from '../secrets/detect.ts';
import { itemVersion, type GroomingItem, type ItemLevel } from './item.ts';
import { resolveRole, rolesHeldBy, type GroomingRole, type TeamRoster } from './roles.ts';

export type Decision = 'approve' | 'na' | 'changes';

export interface PostedComment {
  item: string;
  actor: string;
  role: GroomingRole;
  body: string;
}

export interface RecordInput {
  item: GroomingItem;
  role: string;
  decision: Decision;
  actor: string;
  /** The person's typed words in this session. Missing or vague text posts nothing. */
  explicit_instruction?: string | null;
  note?: string;
  team?: TeamRoster;
  /** Version shown earlier in the session. If the item moved, nothing is posted. */
  shown_version?: string;
}

export interface RecordResult {
  posted: boolean;
  comment: string | null;
  error?: 'instruction_required' | 'role_unknown' | 'role_not_held' | 'item_changed' | 'secret_rejected' | 'decision_invalid';
  message: string;
}

const VAGUE = /^(looks good|lgtm|ok|okay|fine|yes|sure|ship it|sounds good)[.!]?$/i;

const DECISION_WORDS: Record<Decision, RegExp> = {
  approve: /\b(approve|approval|approved)\b/i,
  na: /\b(n\/?a|not applicable)\b/i,
  changes: /\b(changes|change requested|request changes)\b/i,
};

export function isExplicitInstruction(text: string | null | undefined, decision: Decision): boolean {
  if (!text || !text.trim()) return false;
  const t = text.trim();
  if (VAGUE.test(t)) return false;
  if (DECISION_WORDS[decision].test(t)) return true;
  return /\b(record|post|submit) (it|that|this|the (decision|approval|comment))\b/i.test(t);
}

export function formatApprovalComment(opts: {
  item: string;
  level: ItemLevel;
  role: GroomingRole;
  decision: Decision;
  version: string;
  note?: string;
}): string {
  const lines = [
    'FLEET-APPROVAL v1',
    `item: ${opts.item}`,
    `level: ${opts.level}`,
    `role: ${opts.role}`,
    `decision: ${opts.decision}`,
    `version: ${opts.version}`,
  ];
  if (opts.note?.trim()) lines.push('', opts.note.trim());
  return lines.join('\n');
}

export class CommentLog {
  readonly comments: PostedComment[] = [];
  post(comment: PostedComment): void { this.comments.push(comment); }
}

export function recordDecision(input: RecordInput, log: CommentLog = new CommentLog()): RecordResult {
  const role = resolveRole(input.role);
  if (!role) {
    return { posted: false, comment: null, error: 'role_unknown', message: 'role must be product, design, or engineering' };
  }
  if (input.decision !== 'approve' && input.decision !== 'na' && input.decision !== 'changes') {
    return { posted: false, comment: null, error: 'decision_invalid', message: 'decision must be approve, na, or changes' };
  }
  if (input.team) {
    const held = rolesHeldBy(input.team, input.actor);
    if (!held.includes(role)) {
      return { posted: false, comment: null, error: 'role_not_held', message: `${input.actor} does not hold the ${role} role` };
    }
  }
  if (!isExplicitInstruction(input.explicit_instruction, input.decision)) {
    return {
      posted: false,
      comment: null,
      error: 'instruction_required',
      message: 'no explicit instruction in this session; nothing was posted',
    };
  }
  const version = itemVersion(input.item);
  if (input.shown_version && input.shown_version !== version) {
    return {
      posted: false,
      comment: null,
      error: 'item_changed',
      message: 'the item changed since it was shown; show the change and ask again',
    };
  }
  const comment = formatApprovalComment({
    item: input.item.id,
    level: input.item.level,
    role,
    decision: input.decision,
    version,
    note: input.note,
  });
  try {
    assertNoSecrets({ comment, note: input.note ?? '', instruction: input.explicit_instruction ?? '' });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'secret_rejected';
    return { posted: false, comment: null, error: 'secret_rejected', message };
  }
  log.post({ item: input.item.id, actor: input.actor, role, body: comment });
  return { posted: true, comment, message: 'posted' };
}
