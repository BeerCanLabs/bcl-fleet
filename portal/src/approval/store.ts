// In-memory grooming items and the approvals recorded against them.

import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { ContentHashes } from './content.ts';
import { type ApprovalDecision, type ApprovalInput, classifyApproval, type TeamMember } from './count.ts';

export interface GroomingItem {
  productId: string;
  id: string;
  version: number;
  /** Fingerprint of the content at this version. Missing when only a version number was given. */
  contentHash?: string;
  documentHash?: string;
}

export interface RecordedApproval {
  memberId: string;
  role: string;
  version: number;
  /** Fingerprint of the content this approval covers, copied from the item when it was approved. */
  contentHash?: string;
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

/** A lock from another host is taken as left behind after this long. Locks are held for milliseconds. */
const STALE_LOCK_MS = 30_000;
const HOST = hostname().replace(/\s+/g, '') || 'unknown-host';
/** Tells this process from an earlier one with the same id. */
const PROCESS_MARK = randomUUID();

/** An item's recorded fingerprints, when it has them. */
function hashesOf(item: GroomingItem): ContentHashes | undefined {
  if (typeof item.contentHash !== 'string' || !item.contentHash) return undefined;
  return { contentHash: item.contentHash, ...(typeof item.documentHash === 'string' ? { documentHash: item.documentHash } : {}) };
}

const MAX_VERSION = 100_000;
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

export class InMemoryApprovalStore {
  private items = new Map<string, GroomingItem>();
  private approvals = new Map<string, RecordedApproval[]>();

  private key(productId: string, itemId: string) { return `${productId}\0${itemId}`; }

  /** Runs a change once no other process is changing the approvals. In memory there is no other process. */
  async whenFree<T>(change: () => T, _waitMs: number, before?: () => Promise<void>): Promise<T> { await before?.(); return change(); }

  /** Forgets every product's items and approvals in memory. */
  protected clearAll(): void {
    this.items.clear();
    this.approvals.clear();
  }

  /**
   * Records an item's version, and its content when the caller has it. A version never goes down, because an approval
   * of the earlier version would count again. Content that changed gets a higher version than the one it replaces,
   * whatever version was asked for, so an approval stays with exactly what was approved. Returns what was recorded.
   */
  putItem(productId: string, id: string, version: number, content?: ContentHashes): GroomingItem {
    assertNoSecrets({ productId, id, version });
    const errors: string[] = [];
    if (!ITEM_ID.test(id)) errors.push('item id must be 1-100 letters, digits, dot, colon, dash or underscore');
    // A version never goes down again, so a slip such as 9999999999 would be there for good.
    if (!Number.isInteger(version) || version < 1) errors.push('item version must be a positive integer');
    else if (version > MAX_VERSION) errors.push(`item version must be at most ${MAX_VERSION}`);
    if (errors.length) throw new ApprovalError('item_invalid', errors);
    const existing = this.items.get(this.key(productId, id));
    if (existing && version < existing.version) {
      throw new ApprovalError('item_version_conflict', [`item ${id} is at version ${existing.version}; a version cannot go down`]);
    }
    const changed = Boolean(existing && content && existing.contentHash !== content.contentHash);
    const kept = content ?? existing;
    const item: GroomingItem = {
      productId,
      id,
      version: changed && version === existing!.version ? version + 1 : version,
      ...(kept?.contentHash ? { contentHash: kept.contentHash } : {}),
      ...(kept?.documentHash ? { documentHash: kept.documentHash } : {}),
    };
    this.items.set(this.key(productId, id), item);
    return { ...item };
  }

  /** The version an item with this content is, or will be once it is recorded. */
  versionFor(productId: string, id: string, content: ContentHashes): number {
    const existing = this.getItem(productId, id);
    if (!existing) return 1;
    return existing.contentHash === content.contentHash ? existing.version : existing.version + 1;
  }

  /**
   * Records the content of an item from before content was recorded, at the version it has. Approvals given before then
   * do not name their content, so they stop counting: nothing shows that they cover this content.
   */
  adoptContent(productId: string, id: string, content: ContentHashes): void {
    const existing = this.items.get(this.key(productId, id));
    if (existing && !existing.contentHash) this.items.set(this.key(productId, id), { ...existing, ...content });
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
    if (input.contentHash && input.contentHash !== item.contentHash) {
      throw new ApprovalError('item_version_conflict', [`item ${itemId} changed since it was shown; read it again before you approve it`]);
    }
    const member = team.find((m) => m.id === input.memberId);
    const role = input.role && input.role.length > 0 ? input.role : (member?.role ?? '');
    const decision = classifyApproval({ ...input, role, contentHash: item.contentHash }, team, { roles: requiredRoles }, item.version, item.contentHash);
    const rec: RecordedApproval = {
      memberId: input.memberId,
      role,
      version: input.version,
      ...(item.contentHash ? { contentHash: item.contentHash } : {}),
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
        { memberId: rec.memberId, role: rec.role, version: rec.version, contentHash: rec.contentHash },
        team,
        { roles: requiredRoles },
        item.version,
        item.contentHash,
      ),
    }));
  }

  allProducts(): string[] {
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
      if (!this.items.has(this.key(productId, item.id))) { this.putItem(productId, item.id, item.version, hashesOf(item)); added = true; }
    }
    for (const [itemId, list] of Object.entries(snapshot.approvals ?? {})) {
      const k = this.key(productId, itemId);
      if (!this.approvals.has(k) && this.items.has(k)) { this.approvals.set(k, structuredClone(list)); added = true; }
    }
    return added;
  }

  /** Every product's snapshot, by product id, read in one pass. */
  protected exportAll(): Record<string, { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }> {
    const all = new Map<string, { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> }>();
    const of = (productId: string) => {
      let found = all.get(productId);
      if (!found) { found = { items: [], approvals: {} }; all.set(productId, found); }
      return found;
    };
    for (const item of this.items.values()) of(item.productId).items.push(item);
    for (const [k, list] of this.approvals) {
      const at = k.indexOf('\0');
      of(k.slice(0, at)).approvals[k.slice(at + 1)] = list;
    }
    return Object.fromEntries([...all].sort(([a], [b]) => (a < b ? -1 : 1)));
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
    // A grooming record whose approvals copy has no items is read as a record with no items kept in it, as addMissing does.
    for (const item of snapshot.items ?? []) this.items.set(this.key(productId, item.id), { productId, id: item.id, version: item.version, ...hashesOf(item) });
    for (const [itemId, list] of Object.entries(snapshot.approvals ?? {})) {
      this.approvals.set(this.key(productId, itemId), structuredClone(list));
    }
  }
}

/** File times move in steps of a few milliseconds, so a file someone else changed this recently is read once more. */
const STAMP_SETTLES_MS = 50;

/** What tells one version of an open file from another. */
function stampOf(fd: number): { stamp: string; settled: boolean } {
  const s = fstatSync(fd, { bigint: true });
  return {
    stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`,
    settled: Date.now() - Number(s.ctimeNs / 1_000_000n) > STAMP_SETTLES_MS,
  };
}

type ProductApprovals = { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> };

/** A stored approvals file the portal cannot read is left unchanged, and the portal does not start with it. */
export class ApprovalsFileError extends Error {
  constructor(message: string) {
    super(message + '. The portal did not start, and the file was left unchanged. Fix or restore the file, then start the portal again.');
  }
}

/**
 * approvals.json became unreadable while the portal was running. The message names approvals.json, not its path.
 */
export class ApprovalsFileUnreadable extends Error {
  readonly code = 'approvals_file_unreadable';
  constructor() {
    super('approvals_file_unreadable: approvals.json in the data folder cannot be used, so recorded approvals cannot be read from it.');
  }
}

/**
 * approvals.json.lock was held by another live process for longer than the portal waits. The message names no path.
 */
export class ApprovalsLockTimeout extends Error {
  readonly code = 'approvals_lock_timeout';
  constructor() {
    super('approvals_lock_timeout: the approvals in the data folder are being changed by another process; nothing was recorded. Try again.');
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
  private lastText: string | null = null;
  /** The file as it was when lastText was read or written. Null when that cannot be told apart from a later write. */
  private lastStamp: string | null = null;
  private lockDepth = 0;
  /** What grooming records hold that approvals.json does not have yet, by product. Written with the next change. */
  private readonly offered = new Map<string, { snapshot: ProductApprovals; contents: Array<{ id: string; content: ContentHashes }> }>();

  private readonly lockWaitMs: number;

  /**
   * `lockWaitMs` is how long a change waits for another process that holds the lock. The wait holds up the thread, which
   * suits the command-line tool. The running portal answers everyone on that thread, so it passes 0 and waits in
   * `whenFree` instead.
   */
  constructor(dir: string, opts: { lockWaitMs?: number } = {}) {
    super();
    this.lockWaitMs = opts.lockWaitMs ?? 15_000;
    this.dir = dir;
    this.file = join(dir, 'approvals.json');
    this.loadFile();
  }

  /** The products that have items or approvals in the file. */
  productsInFile(): Set<string> {
    return new Set(this.allProducts());
  }

  private loadFile(): void {
    if (!existsSync(this.file)) { this.lastText = null; return; }
    const { text, stamp } = this.readFile();
    this.loadText(text);
    this.lastText = text;
    this.lastStamp = stamp;
  }

  /** The file's content and stamp, from one open file so that they belong together. */
  private readFile(): { text: string; stamp: string | null } {
    const fd = openSync(this.file, 'r');
    try {
      const { stamp, settled } = stampOf(fd);
      return { text: readFileSync(fd, 'utf8'), stamp: settled ? stamp : null };
    } finally {
      closeSync(fd);
    }
  }

  /** Whether the file is certainly the one last read or written. Opening it makes a network file system look again. */
  private unchangedOnDisk(): boolean {
    if (this.lastStamp === null) return false;
    const fd = openSync(this.file, 'r');
    try { return stampOf(fd).stamp === this.lastStamp; } finally { closeSync(fd); }
  }

  private loadText(text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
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

  /**
   * Reads approvals.json again when another process, such as the grooming command-line tool, has replaced it since this
   * store last read or wrote it, so a running portal lists approvals recorded while it runs and does not write an older
   * copy back over them (docs/guided-setup.md, "A running portal lists approvals the grooming command-line tool records
   * without a restart"). The new content is checked before it replaces what is kept in memory. A file that cannot be
   * used throws ApprovalsFileUnreadable; a file that is gone leaves what is kept in memory.
   *
   * The file holds every product's approvals, so a read does not read it again while its stamp says it is the same
   * file. A change passes `compare`: it is about to replace the file, so it goes by the content, never by the stamp.
   */
  refreshFromDisk(opts: { compare?: boolean } = {}): void {
    let text: string;
    let stamp: string | null;
    try {
      if (!opts.compare && this.unchangedOnDisk()) return;
      ({ text, stamp } = this.readFile());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new ApprovalsFileUnreadable();
    }
    if (text === this.lastText) { this.lastStamp = stamp; return; }
    const fresh = new InMemoryApprovalStore();
    try {
      const parsed = JSON.parse(text) as { products?: unknown };
      const products = parsed?.products;
      if (!products || typeof products !== 'object' || Array.isArray(products)) throw new Error('no products');
      for (const [productId, snap] of Object.entries(products as Record<string, ProductApprovals>)) {
        if (!snap || !Array.isArray(snap.items) || typeof snap.approvals !== 'object' || !snap.approvals) throw new Error('bad entry');
        assertNoSecrets(snap);
        fresh.importProduct(productId, snap);
      }
    } catch {
      throw new ApprovalsFileUnreadable();
    }
    super.clearAll();
    for (const productId of fresh.allProducts()) super.importProduct(productId, fresh.exportProduct(productId));
    this.lastText = text;
    this.lastStamp = stamp;
    for (const productId of [...this.offered.keys()]) {
      // What the new file has already need not be offered again. One product's bad record is not another's problem.
      try { if (!this.adoptOffered(productId)) this.offered.delete(productId); } catch { this.offered.delete(productId); }
    }
  }

  /**
   * Takes in what a product's grooming record holds that is not kept here yet: items and approvals from before
   * approvals.json existed, and the content of items from before content was recorded. Reading a record writes nothing,
   * so this is in memory only; the next change writes it.
   */
  offer(productId: string, snapshot: ProductApprovals, contents: Array<{ id: string; content: ContentHashes }>): void {
    this.refreshFromDisk();
    // With an earlier offer still in memory only, "nothing to add" does not mean that the file has it.
    const unsaved = this.offered.get(productId);
    this.offered.set(productId, { snapshot: structuredClone(snapshot), contents });
    try {
      if (!this.adoptOffered(productId) && !unsaved) this.offered.delete(productId);
    } catch (err) {
      // A record that cannot be taken in does not take away what an earlier one brought.
      if (unsaved) this.offered.set(productId, unsaved);
      else this.offered.delete(productId);
      throw err;
    }
  }

  /** Adds what was offered for a product to what is kept in memory. False when all of it was there already. */
  private adoptOffered(productId: string): boolean {
    const { snapshot, contents } = this.offered.get(productId)!;
    const before = this.writing;
    this.writing = true; // the changes below stay in memory
    try {
      let added = super.addMissing(productId, snapshot);
      for (const { id, content } of contents) {
        const item = super.getItem(productId, id);
        if (item && !item.contentHash) { super.adoptContent(productId, id, content); added = true; }
      }
      return added;
    } finally {
      this.writing = before;
    }
  }

  /**
   * Whether the lock file was left by a process that has stopped. A lock is held for milliseconds. It names its process
   * id, its host and a mark made when that process started:
   * - this host and this process id with another mark: a process before this one had the id (in a container the portal
   *   is always process 1), so it has stopped;
   * - this host and another process id: ask the system whether that process runs;
   * - another host, such as a second container on the same folder: its processes cannot be seen from here, so only age
   *   tells. A lock with no host, from an earlier version, is judged by its process id, and by age when the id is ours.
   */
  private lockIsStale(text: string, ageMs: number): boolean {
    const [pidText, host, mark] = text.trim().split(/\s+/);
    const old = ageMs > STALE_LOCK_MS;
    const pid = Number(pidText);
    if (!pidText || !Number.isInteger(pid) || pid <= 0) return ageMs > 5_000; // being written, or never finished
    if (host && host !== HOST) return old;
    if (pid === process.pid) return host ? mark !== PROCESS_MARK || this.lockDepth === 0 : old;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  }

  /** Takes a stale lock away. False when someone else took or replaced it meanwhile; theirs is left in place. */
  private removeStaleLock(lock: string, text: string): boolean {
    const aside = `${lock}.${randomUUID()}`;
    try { renameSync(lock, aside); } catch { return false; }
    try {
      if (readFileSync(aside, 'utf8') === text) return true;
      try { linkSync(aside, lock); } catch { /* a newer lock is there already */ }
      return false;
    } finally {
      try { unlinkSync(aside); } catch { /* already gone */ }
    }
  }

  /** True when no live process holds the lock right now. A stale lock is removed. */
  private lockIsFree(lock: string): boolean {
    try {
      const text = readFileSync(lock, 'utf8');
      return this.lockIsStale(text, Date.now() - statSync(lock).mtimeMs) && this.removeStaleLock(lock, text);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  /**
   * Runs a change once the lock is free, and leaves other requests answered while it waits. The lock is taken before the
   * change starts, so a change that finds it taken has done nothing yet and is tried again. `before` runs ahead of each
   * try, for what must be true when the change happens and not when the wait began.
   */
  override async whenFree<T>(change: () => T, waitMs: number, before?: () => Promise<void>): Promise<T> {
    const start = Date.now();
    for (;;) {
      await before?.();
      let started = false;
      try {
        return this.withLock(() => { started = true; return change(); }, 0);
      } catch (err) {
        if (started || !(err instanceof ApprovalsLockTimeout) || Date.now() - start >= waitMs) throw err;
      }
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
  }

  /**
   * Runs fn while holding approvals.json.lock in the data folder, so the portal and the grooming command-line tool do
   * not read and write approvals.json at the same time. A lock left by a process that has stopped is removed.
   */
  withLock<T>(fn: () => T, waitMs = this.lockWaitMs): T {
    if (this.lockDepth > 0) return fn();
    const lock = this.file + '.lock';
    mkdirSync(this.dir, { recursive: true });
    const start = Date.now();
    const own = `${process.pid} ${HOST} ${PROCESS_MARK}\n`;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lock, 'wx');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // A data folder that cannot be written cannot hold the lock either; go on without it, and the write that
        // follows fails closed as before, without the file path.
        if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return fn();
        if (code !== 'EEXIST') throw err;
        if (this.lockIsFree(lock)) continue;
        // Waited too long for another live process: answer plainly, without the lock file path.
        if (Date.now() - start >= waitMs) throw new ApprovalsLockTimeout();
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        continue;
      }
      try {
        writeSync(fd, own);
        this.lockDepth++;
        try {
          return fn();
        } finally {
          this.lockDepth--;
        }
      } finally {
        closeSync(fd);
        // Only this process's lock: one held past the age limit may have been taken over from another host.
        try { if (readFileSync(lock, 'utf8') === own) unlinkSync(lock); } catch { /* already gone */ }
      }
    }
  }

  private write(): void {
    mkdirSync(this.dir, { recursive: true });
    const text = JSON.stringify({ products: this.exportAll() }, null, 2) + '\n';
    writeDataFileSync(this.file, text, this.file + '.tmp'); // the lock is held, so nobody else uses this name
    this.lastText = text;
    this.lastStamp = null;
    try {
      // The lock is still held, so this is the file just written.
      const fd = openSync(this.file, 'r');
      try { this.lastStamp = stampOf(fd).stamp; } finally { closeSync(fd); }
    } catch { /* the next read reads it */ }
    this.offered.clear(); // it is in the file now
  }

  private persistChange(productId: string, change: () => void): void {
    if (this.writing) { change(); return; }
    this.withLock(() => this.persistChangeLocked(productId, change));
  }

  private persistChangeLocked(productId: string, change: () => void): void {
    this.refreshFromDisk({ compare: true });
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

  override putItem(productId: string, id: string, version: number, content?: ContentHashes): GroomingItem {
    let item!: GroomingItem;
    this.persistChange(productId, () => { item = super.putItem(productId, id, version, content); });
    return item;
  }

  override adoptContent(productId: string, id: string, content: ContentHashes): void {
    const existing = this.getItem(productId, id);
    if (existing && !existing.contentHash) this.persistChange(productId, () => { super.adoptContent(productId, id, content); });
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
    if (this.lockDepth === 0) {
      try {
        this.withLock(() => this.restoreProduct(productId, snapshot));
      } catch {
        // The restored approvals could not be written; the original failure is reported.
      }
      return;
    }
    // An approvals.json that cannot be used is left unchanged, not replaced by the state kept in memory.
    try {
      this.refreshFromDisk({ compare: true });
    } catch (err) {
      if (err instanceof ApprovalsFileUnreadable) return;
      throw err;
    }
    super.restoreProduct(productId, snapshot);
    // Write the restored state back to approvals.json. A failure here is ignored so the original failure is reported.
    this.write();
  }

  override getItem(productId: string, id: string): GroomingItem | null {
    if (!this.writing) this.refreshFromDisk();
    return super.getItem(productId, id);
  }

  override list(productId: string, itemId: string, team: TeamMember[], requiredRoles: string[]): RecordedApproval[] {
    if (!this.writing) this.refreshFromDisk();
    return super.list(productId, itemId, team, requiredRoles);
  }

  override exportProduct(productId: string): ProductApprovals {
    if (!this.writing && this.lockDepth === 0) this.refreshFromDisk();
    return super.exportProduct(productId);
  }
}
