// Only approved epics and epic maps move on to breakdown (process/grooming.md).
// Uses the existing approval count: required role, team member, current version. Agents never count.

import { classifyApproval, type TeamMember } from '../approval/count.ts';
import type { InMemoryApprovalStore, RecordedApproval } from '../approval/store.ts';

export class GateError extends Error {
  readonly code: 'epic_unapproved' | 'grooming_forbidden' | 'grooming_not_found' | 'item_not_found';
  readonly errors: string[];
  constructor(code: GateError['code'], errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

const AGENT_ID = /\[bot\]$/i;

export function epicItemId(epicNumber: number): string {
  return `epic-${epicNumber}`;
}

export function mapItemId(epicNumber: number): string {
  return `map-${epicNumber}`;
}

/** The grooming item a story is approved as. */
export function storyItemId(storyNumber: number): string {
  return `story-${storyNumber}`;
}

/** The number in a reference such as `#12`, or null. */
export function storyNumber(ref: unknown): number | null {
  const m = /^#?([1-9]\d{0,8})$/.exec(String(ref ?? '').trim());
  return m ? Number(m[1]) : null;
}

export function actorOnTeam(actor: string, team: TeamMember[]): boolean {
  const id = actor.trim();
  if (!id || AGENT_ID.test(id)) return false;
  return team.some((m) => m.id === id);
}

/** Fail closed: a missing actor, an agent, or someone off the team cannot see this product's grooming. */
export function assertCanSeeGrooming(actor: string, team: TeamMember[]): void {
  if (!actorOnTeam(actor, team)) {
    throw new GateError('grooming_forbidden', ['this product team\'s grooming is not visible to that actor']);
  }
}

export function countingApprovals(approvals: RecordedApproval[]): RecordedApproval[] {
  return approvals.filter((a) => a.decision.counts);
}

/** An item is approved when every role the product requires has a counting approval on the current version. */
export function itemApproved(approvals: RecordedApproval[], requiredRoles: string[]): boolean {
  const roles = requiredRoles.filter((r) => r.length > 0);
  if (!roles.length) return false;
  const counting = countingApprovals(approvals);
  return roles.every((role) => counting.some((a) => a.role === role));
}

export interface MoveOnCheck {
  approved: boolean;
  epic: { id: string; version: number; approved: boolean; counting: RecordedApproval[] };
  map: { id: string; version: number; approved: boolean; counting: RecordedApproval[] };
  reasons: string[];
}

export function checkEpicMayMoveOn(opts: {
  productId: string;
  epicNumber: number;
  team: TeamMember[];
  requiredRoles: string[];
  approvals: InMemoryApprovalStore;
}): MoveOnCheck {
  const epicId = epicItemId(opts.epicNumber);
  const mapId = mapItemId(opts.epicNumber);
  const epicItem = opts.approvals.getItem(opts.productId, epicId);
  const mapItem = opts.approvals.getItem(opts.productId, mapId);
  const reasons: string[] = [];
  if (!epicItem) reasons.push(`epic ${epicId} was not found`);
  if (!mapItem) reasons.push(`epic map ${mapId} was not found`);
  if (!Array.isArray(opts.team) || opts.team.length === 0) reasons.push('product has no team');
  if (!opts.requiredRoles.length) reasons.push('product approval rule lists no roles');

  const epicList = epicItem ? opts.approvals.list(opts.productId, epicId, opts.team, opts.requiredRoles) : [];
  const mapList = mapItem ? opts.approvals.list(opts.productId, mapId, opts.team, opts.requiredRoles) : [];
  const epicOk = !!epicItem && itemApproved(epicList, opts.requiredRoles);
  const mapOk = !!mapItem && itemApproved(mapList, opts.requiredRoles);
  if (epicItem && !epicOk) {
    reasons.push(`epic ${epicId} is not approved at version ${epicItem.version} by every required role`);
  }
  if (mapItem && !mapOk) {
    reasons.push(`epic map ${mapId} is not approved at version ${mapItem.version} by every required role`);
  }
  return {
    approved: reasons.length === 0 && epicOk && mapOk,
    epic: {
      id: epicId,
      version: epicItem?.version ?? 0,
      approved: epicOk,
      counting: countingApprovals(epicList),
    },
    map: {
      id: mapId,
      version: mapItem?.version ?? 0,
      approved: mapOk,
      counting: countingApprovals(mapList),
    },
    reasons,
  };
}

export function assertEpicMayMoveOn(opts: Parameters<typeof checkEpicMayMoveOn>[0]): MoveOnCheck {
  const check = checkEpicMayMoveOn(opts);
  if (!check.approved) throw new GateError('epic_unapproved', check.reasons);
  return check;
}

/** Classify one approval with the same checker Ready rules use. Exported so tests can show agents never count. */
export function approvalWouldCount(
  memberId: string,
  version: number,
  team: TeamMember[],
  requiredRoles: string[],
  currentVersion: number,
  role?: string,
): boolean {
  return classifyApproval({ memberId, role, version }, team, { roles: requiredRoles }, currentVersion).counts;
}
