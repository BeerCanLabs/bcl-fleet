// In-memory grooming items and the approvals recorded against them.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

  protected allProducts(): string[] {
    const ids = new Set<string>();
    for (const item of this.items.values()) ids.add(item.productId);
    for (const k of this.approvals.keys()) ids.add(k.split('\0')[0]!);
    return [...ids];
  }

  /** Replaces one product's items and approvals with a snapshot. */
  protected replaceProduct(productId: string, snapshot: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }): void {
    for (const [k, item] of [...this.items]) if (item.productId === productId) this.items.delete(k);
    for (const k of [...this.approvals.keys()]) if (k.split('\0')[0] === productId) this.approvals.delete(k);
    this.applySnapshot(productId, snapshot);
  }

  /**
   * Puts one product's items and approvals back to an earlier snapshot, in memory only. The grooming workspace uses it
   * to undo a change whose grooming record could not be written (docs/guided-setup.md, "Grooming records and recorded
   * approvals survive a portal restart").
   */
  restoreProduct(productId: string, snapshot: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }): void {
    this.replaceProduct(productId, snapshot);
  }

  /** Adds the snapshot's items that are not kept yet, and its approvals for items that had none. */
  protected addMissing(productId: string, snapshot: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }): boolean {
    let added = false;
    for (const item of snapshot.items ?? []) {
      if (!this.items.has(this.key(productId, item.id))) { this.putItem(productId, item.id, item.version); added = true; }
    }
    for (const [itemId, list] of Object.entries(snapshot.approvals ?? {})) {
      const k = this.key(productId, itemId);
      if (!this.approvals.has(k) && this.items.has(k)) { this.approvals.set(k, structuredClone(list)); added = true; }
    }
    return added;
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
    this.applySnapshot(productId, snapshot);
  }

  private applySnapshot(productId: string, snapshot: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }): void {
    for (const item of snapshot.items) this.items.set(this.key(productId, item.id), { productId, id: item.id, version: item.version });
    for (const [itemId, list] of Object.entries(snapshot.approvals ?? {})) {
      this.approvals.set(this.key(productId, itemId), structuredClone(list));
    }
  }
}

type ProductApprovals = { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> };

/** A stored approvals file the portal cannot read is left unchanged, and the portal does not start with it. */
export class ApprovalsFileError extends Error {
  constructor(message: string) {
    super(message + '. The portal did not start, and the file was left unchanged. Fix or restore the file, then start the portal again.');
  }
}

/**
 * Grooming items and recorded approvals kept in one JSON file, <dataDir>/approvals.json, so they survive a
 * portal restart (docs/guided-setup.md, "Grooming records and recorded approvals survive a portal restart").
 * A change counts only when it is written; if the write fails, the change is undone in memory and the error is thrown.
 */
export class FileApprovalStore extends InMemoryApprovalStore {
  private readonly file: string;
  private readonly dir: string;
  private writing = false;

  constructor(dir: string) {
    super();
    this.dir = dir;
    this.file = join(dir, 'approvals.json');
    this.loadFile();
  }

  /** The products that have items or approvals in the file. */
  productsInFile(): Set<string> {
    return new Set(this.allProducts());
  }

  private loadFile(): void {
    if (!existsSync(this.file)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch (err) {
      throw new ApprovalsFileError(this.file + ' cannot be read as JSON: ' + (err as Error).message);
    }
    const products = (parsed as { products?: unknown })?.products;
    if (!products || typeof products !== 'object' || Array.isArray(products)) {
      throw new ApprovalsFileError(this.file + ' does not hold a products object');
    }
    for (const [productId, snap] of Object.entries(products as Record<string, ProductApprovals>)) {
      if (!snap || !Array.isArray(snap.items) || typeof snap.approvals !== 'object') {
        throw new ApprovalsFileError(this.file + ' holds an entry for ' + productId + ' that is not items and approvals');
      }
      try {
        assertNoSecrets(snap);
        super.importProduct(productId, snap);
      } catch (err) {
        throw new ApprovalsFileError(this.file + ' holds an entry for ' + productId + ' the portal would not have written: ' + (err as Error).message);
      }
    }
  }

  private write(): void {
    const products: Record<string, ProductApprovals> = {};
    for (const id of this.allProducts().sort()) products[id] = this.exportProduct(id);
    mkdirSync(this.dir, { recursive: true });
    const tmp = this.file + '.tmp';
    writeFileSync(tmp, JSON.stringify({ products }, null, 2) + '\n');
    renameSync(tmp, this.file);
  }

  private persistChange(productId: string, change: () => void): void {
    if (this.writing) { change(); return; }
    const before = this.exportProduct(productId);
    change();
    try {
      this.writing = true;
      this.write();
    } catch (err) {
      this.replaceProduct(productId, before);
      throw err;
    } finally {
      this.writing = false;
    }
  }

  override putItem(productId: string, id: string, version: number): GroomingItem {
    let item!: GroomingItem;
    this.persistChange(productId, () => { item = super.putItem(productId, id, version); });
    return item;
  }

  override record(productId: string, itemId: string, input: ApprovalInput, team: TeamMember[], requiredRoles: string[]): RecordedApproval {
    let rec!: RecordedApproval;
    this.persistChange(productId, () => { rec = super.record(productId, itemId, input, team, requiredRoles); });
    return rec;
  }

  override importProduct(productId: string, snapshot: ProductApprovals): void {
    this.persistChange(productId, () => { super.replaceProduct(productId, snapshot); });
  }

  override restoreProduct(productId: string, snapshot: ProductApprovals): void {
    super.restoreProduct(productId, snapshot);
    // Write the restored state back to approvals.json. A failure here is ignored so the original failure is reported.
    this.write();
  }

  /** Adds items and approvals from a grooming record that are not kept yet; returns true when something was added. */
  adoptMissing(productId: string, snapshot: ProductApprovals): boolean {
    let added = false;
    this.persistChange(productId, () => { added = super.addMissing(productId, snapshot); });
    return added;
  }
}
