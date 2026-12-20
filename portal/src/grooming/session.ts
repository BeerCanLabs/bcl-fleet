// One grooming session: show the role view, then post only if the person gives an explicit instruction.

import { recordDecision, CommentLog, type Decision, type RecordResult } from './approval.ts';
import { itemVersion, parseGroomingItem, type GroomingItem } from './item.ts';
import { resolveRole, rolesHeldBy, type ApprovalRule, type GroomingRole, type TeamRoster } from './roles.ts';
import { viewForRole, type RoleView } from './view.ts';

export interface SessionStart {
  actor: string;
  role?: string;
  team?: TeamRoster;
  approval_rule?: ApprovalRule;
}

export class GroomingSession {
  readonly actor: string;
  readonly log: CommentLog;
  readonly approval_rule?: ApprovalRule;
  readonly team?: TeamRoster;
  role: GroomingRole | null;
  item: GroomingItem | null = null;
  shown_version: string | null = null;

  constructor(start: SessionStart, log: CommentLog = new CommentLog()) {
    this.actor = start.actor;
    this.team = start.team;
    this.approval_rule = start.approval_rule;
    this.log = log;
    this.role = start.role ? resolveRole(start.role) : this.inferRole();
  }

  private inferRole(): GroomingRole | null {
    if (!this.team) return null;
    const held = rolesHeldBy(this.team, this.actor);
    return held.length === 1 ? held[0]! : null;
  }

  view(text: string, role?: string): RoleView {
    const resolved = role ? resolveRole(role) : this.role;
    if (!resolved) throw Object.assign(new Error('role_unknown'), { code: 'role_unknown' });
    this.role = resolved;
    this.item = parseGroomingItem(text);
    this.shown_version = itemVersion(this.item);
    return viewForRole(this.item, resolved, this.approval_rule);
  }

  /** End the session with no instruction. Posts nothing. */
  end(): RecordResult {
    return {
      posted: false,
      comment: null,
      error: 'instruction_required',
      message: 'session ended with no explicit instruction; nothing was posted',
    };
  }

  record(decision: Decision, explicit_instruction?: string | null, note?: string): RecordResult {
    if (!this.item || !this.role) {
      return { posted: false, comment: null, error: 'role_unknown', message: 'open an item as a role before recording a decision' };
    }
    return recordDecision({
      item: this.item,
      role: this.role,
      decision,
      actor: this.actor,
      explicit_instruction,
      note,
      team: this.team,
      shown_version: this.shown_version ?? undefined,
    }, this.log);
  }
}
