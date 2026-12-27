// Whether a grooming approval counts (process/approval.md). Fail closed.

export interface TeamMember {
  id: string;
  role: string;
}

export interface ApprovalRule {
  roles: string[];
}

export interface ApprovalInput {
  memberId: string;
  /** Role the member claims. Omitted = the role they hold on the team. */
  role?: string;
  version: number;
  /** Fingerprint of the content that was approved (content.ts). Missing on approvals from before it was recorded. */
  contentHash?: string;
}

export type ApprovalClass = 'counts' | 'ignored' | 'stale' | 'invalid';

export interface ApprovalDecision {
  class: ApprovalClass;
  counts: boolean;
  reason: string;
}

const AGENT_ID = /\[bot\]$/i;

function ignored(reason: string): ApprovalDecision {
  return { class: 'ignored', counts: false, reason };
}

/** Classify one approval against the product team, the approval rule, and the item's current version. */
export function classifyApproval(
  approval: ApprovalInput,
  team: TeamMember[],
  rule: ApprovalRule,
  currentVersion: number,
  /** Fingerprint of the item's current content, when the portal knows it. */
  currentHash?: string,
): ApprovalDecision {
  if (!Number.isInteger(currentVersion) || currentVersion < 1)
    return { class: 'invalid', counts: false, reason: 'item has no current version' };
  if (!Number.isInteger(approval.version) || approval.version < 1)
    return { class: 'invalid', counts: false, reason: 'approval version must be a positive integer' };

  const memberId = String(approval.memberId ?? '').trim();
  if (!memberId) return ignored('approval has no member id');
  if (AGENT_ID.test(memberId)) return ignored('agent identities never approve');

  if (!Array.isArray(team) || team.length === 0) return ignored('product has no team');
  const required = (rule?.roles ?? []).filter((r) => typeof r === 'string' && r.length > 0);
  if (required.length === 0) return ignored('product approval rule lists no roles');

  const member = team.find((m) => m.id === memberId);
  if (!member) return ignored(`member ${memberId} is not on the product team`);

  const claimed = approval.role === undefined || approval.role === '' ? member.role : approval.role;
  if (claimed !== member.role)
    return ignored(`member ${memberId} holds ${member.role}, not ${claimed}`);
  if (!required.includes(member.role))
    return ignored(`role ${member.role} is not required by the product approval rule`);

  if (approval.version < currentVersion)
    return { class: 'stale', counts: false, reason: `approval is for version ${approval.version}, item is version ${currentVersion}` };
  if (approval.version > currentVersion)
    return { class: 'invalid', counts: false, reason: `approval version ${approval.version} is ahead of item version ${currentVersion}` };

  if (currentHash && approval.contentHash !== currentHash) {
    return {
      class: 'stale',
      counts: false,
      reason: approval.contentHash
        ? 'the content changed after this approval; approve it again'
        : 'this approval was recorded without the content it covers; approve it again',
    };
  }

  return { class: 'counts', counts: true, reason: `role ${member.role} approved current version ${currentVersion}` };
}

export function approvalCounts(
  approval: ApprovalInput,
  team: TeamMember[],
  rule: ApprovalRule,
  currentVersion: number,
): boolean {
  return classifyApproval(approval, team, rule, currentVersion).counts;
}
