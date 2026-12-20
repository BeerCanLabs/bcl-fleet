// In-memory grooming items and the approvals recorded against them.

import { assertNoSecrets } from '../secrets/detect.ts';
import { type ApprovalDecision, type ApprovalInput, classifyApproval, type TeamMember } from './count.ts';

export interface GroomingItem {
  productId: string;
  id: string;
  version: number;
}

export interface RecordedApproval {
  memberId: string;
  role: string;
  version: number;
  recordedAt: string;
  decision: ApprovalDecision;
}

export class ApprovalError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export class InMemoryApprovalStore {
  private items = new Map<string, GroomingItem>();
  private approvals = new Map<string, RecordedApproval[]>();

  private key(productId: string, itemId: string) { return `${productId}\0${itemId}`; }

  putItem(productId: string, id: string, version: number): GroomingItem {
    assertNoSecrets({ productId, id, version });
    const errors: string[] = [];
    if (!ITEM_ID.test(id)) errors.push('item id must be 1-100 letters, digits, dot, colon, dash or underscore');
    if (!Number.isInteger(version) || version < 1) errors.push('item version must be a positive integer');
    if (errors.length) throw new ApprovalError('item_invalid', errors);
    const item: GroomingItem = { productId, id, version };
    this.items.set(this.key(productId, id), item);
    return item;
  }

  getItem(productId: string, id: string): GroomingItem | null {
    return this.items.get(this.key(productId, id)) ?? null;
  }

  record(
    productId: string,
    itemId: string,
    input: ApprovalInput,
    team: TeamMember[],
    requiredRoles: string[],
  ): RecordedApproval {
    assertNoSecrets(input);
    const item = this.getItem(productId, itemId);
    if (!item) throw new ApprovalError('item_not_found', [`item ${itemId} was not found`]);
    const member = team.find((m) => m.id === input.memberId);
    const role = input.role && input.role.length > 0 ? input.role : (member?.role ?? '');
    const decision = classifyApproval({ ...input, role }, team, { roles: requiredRoles }, item.version);
    const rec: RecordedApproval = {
      memberId: input.memberId,
      role,
      version: input.version,
      recordedAt: new Date().toISOString(),
      decision,
    };
    const k = this.key(productId, itemId);
    const list = this.approvals.get(k) ?? [];
    list.push(rec);
    this.approvals.set(k, list);
    return rec;
  }

  list(productId: string, itemId: string, team: TeamMember[], requiredRoles: string[]): RecordedApproval[] {
    const item = this.getItem(productId, itemId);
    if (!item) throw new ApprovalError('item_not_found', [`item ${itemId} was not found`]);
    return (this.approvals.get(this.key(productId, itemId)) ?? []).map((rec) => ({
      ...rec,
      decision: classifyApproval(
        { memberId: rec.memberId, role: rec.role, version: rec.version },
        team,
        { roles: requiredRoles },
        item.version,
      ),
    }));
  }

  /** Snapshot for a file-backed grooming store. Keys stay product-scoped. */
  exportProduct(productId: string): { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> } {
    const prefix = `${productId}\0`;
    const items = [...this.items.values()].filter((item) => item.productId === productId);
    const approvals: Record<string, RecordedApproval[]> = {};
    for (const [k, list] of this.approvals) {
      if (k.startsWith(prefix)) approvals[k.slice(prefix.length)] = structuredClone(list);
    }
    return { items: structuredClone(items), approvals };
  }

  importProduct(productId: string, snapshot: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }): void {
    for (const item of snapshot.items) this.putItem(productId, item.id, item.version);
    for (const [itemId, list] of Object.entries(snapshot.approvals ?? {})) {
      this.approvals.set(this.key(productId, itemId), structuredClone(list));
    }
  }
}
