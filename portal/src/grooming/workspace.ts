// Per-product grooming workspace. A second product team cannot read another product's records.

import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import { ApprovalError, FileApprovalStore, InMemoryApprovalStore, type GroomingItem, type RecordedApproval } from '../approval/store.ts';
import type { ApprovalInput, TeamMember } from '../approval/count.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { parseFrontMatter } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { breakdownApprovedEpic, type Breakdown } from './breakdown.ts';
import { hashEpicMap, hashMarkdown, type ContentHashes } from '../approval/content.ts';
import { assertCanSeeGrooming, assertEpicMayMoveOn, checkEpicMayMoveOn, epicItemId, mapItemId, storyItemId, storyNumber, type MoveOnCheck } from './gate.ts';
import { parsePrd } from './prd.ts';
import { epicHashes, proposeFromPrd, type Proposal } from './propose.ts';

/**
 * The product's current team and current approval rule. The portal passes them so grooming epic approvals and
 * breakdowns decide which approvals count the same way the grooming item approval routes do, after a team or
 * approval rule change (docs/guided-setup.md, "Grooming epic approvals and breakdowns use the product's current team
 * and approval rule"). Without them, the team and rule kept in the grooming record are used.
 */
export interface CurrentApprovalBasis {
  team: TeamMember[];
  approval_rule: { roles: string[] };
}

export interface ProductGrooming {
  productId: string;
  team: TeamMember[];
  approval_rule: { roles: string[] };
  repo?: string;
  proposal: Proposal;
  breakdowns: Record<string, Breakdown>;
}

export class GroomingError extends Error {
  readonly code: string;
  readonly errors: string[];
  constructor(code: string, errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

interface Snapshot {
  grooming: ProductGrooming;
  approvals: { items: GroomingItem[]; approvals: Record<string, RecordedApproval[]> };
}

/**
 * A grooming record that exists but cannot be used as this product's grooming record: not valid JSON, or valid JSON
 * that is not a grooming record for this product (docs/guided-setup.md, "A grooming record that cannot be read is
 * answered plainly and is not overwritten"). The message names no file path and repeats no parser message.
 */
export const GROOMING_RECORD_UNREADABLE =
  'the grooming record for this product in the data folder cannot be read as a grooming record, so nothing was changed. The record is left as it is.';

function groomingRecordUnreadable(): GroomingError {
  return new GroomingError('grooming_file_unreadable', [GROOMING_RECORD_UNREADABLE]);
}

/**
 * A grooming record that exists but cannot be read because of a file system error, such as file permissions (EACCES)
 * or a directory at the record's path (EISDIR). The message names no file path on disk and no operating system error
 * code (docs/guided-setup.md, "The grooming command-line tool leaves out the file path when a grooming record cannot
 * be read because of a file system error").
 */
export const GROOMING_RECORD_FS_UNREADABLE =
  'the grooming record for this product in the data folder could not be read, so nothing was changed. The record is left as it is. Check that the data folder can be read, then try again.';

/**
 * Thrown instead of the operating system's read error. It keeps that error's code (such as EACCES or EISDIR) and
 * syscall, and names no path, so the portal still answers it as a failed read of the data folder, 500
 * data_folder_unreadable with the same message as before. The grooming command-line tool recognizes it and prints
 * data_folder_unreadable with the plain message above.
 */
export class GroomingRecordFsError extends Error {
  readonly code: string;
  readonly syscall: string;
  constructor(code: string, syscall: string) {
    super(GROOMING_RECORD_FS_UNREADABLE);
    this.code = code;
    this.syscall = syscall;
  }
}

/**
 * Reads a grooming record file. A file system error while reading it becomes a GroomingRecordFsError, so callers such
 * as the grooming command-line tool do not print the operating system's message, which names the file path on disk.
 * The error is not swallowed: the read fails, and nothing is written.
 */
function readGroomingRecordFile(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    const e = err as { code?: unknown; syscall?: unknown };
    if (e && typeof e === 'object' && typeof e.syscall === 'string' && typeof e.code === 'string' && /^E[A-Z]+$/.test(e.code)) {
      throw new GroomingRecordFsError(e.code, e.syscall);
    }
    throw err;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const objects = (v: unknown): v is Record<string, unknown>[] => Array.isArray(v) && v.every(isObject);

/** Parses a grooming record file and checks it is a grooming record for this product. */
function parseGroomingRecord(text: string, productId: string): Snapshot {
  let snap: unknown;
  try {
    snap = JSON.parse(text);
  } catch {
    throw groomingRecordUnreadable();
  }
  if (!isObject(snap) || !isObject(snap.grooming)) throw groomingRecordUnreadable();
  const g = snap.grooming;
  if (g.productId !== productId) throw groomingRecordUnreadable();
  if (!objects(g.team) || !g.team.every((m) => typeof m.id === 'string')) throw groomingRecordUnreadable();
  if (!isObject(g.approval_rule) || !Array.isArray(g.approval_rule.roles)) throw groomingRecordUnreadable();
  const p = g.proposal;
  if (!isObject(p) || !objects(p.epics) || !objects(p.maps)) throw groomingRecordUnreadable();
  if (!p.epics.every((e) => Array.isArray(e.stories) && typeof e.markdown === 'string')) throw groomingRecordUnreadable();
  if (!p.maps.every((m) => typeof m.yaml === 'string')) throw groomingRecordUnreadable();
  if (!isObject(g.breakdowns)) throw groomingRecordUnreadable();
  // A record with no approvals copy cannot be read: taking its items and approvals from it fails with a JavaScript
  // message (docs/guided-setup.md, "Review of this branch: a grooming record with no approvals, and approvals with
  // no items").
  if (!isObject(snap.approvals)) throw groomingRecordUnreadable();
  if (snap.approvals.items !== undefined && !objects(snap.approvals.items)) throw groomingRecordUnreadable();
  if (snap.approvals.approvals !== undefined && !isObject(snap.approvals.approvals)) throw groomingRecordUnreadable();
  return snap as unknown as Snapshot;
}

export class GroomingWorkspace {
  readonly approvals: InMemoryApprovalStore;
  private records = new Map<string, ProductGrooming>();
  private dataDir: string | null;

  constructor(opts: { approvals?: InMemoryApprovalStore; dataDir?: string } = {}) {
    this.approvals = opts.approvals ?? new InMemoryApprovalStore();
    this.dataDir = opts.dataDir ?? null;
  }

  private fileFor(productId: string): string | null {
    return this.dataDir ? join(this.dataDir, 'grooming', `${productId}.json`) : null;
  }

  /** The grooming record files as last read or written by this workspace, to notice writes by another process. */
  private seen = new Map<string, string>();

  private load(productId: string): ProductGrooming | null {
    const cached = this.records.get(productId);
    const file = this.fileFor(productId);
    // A grooming record another process, such as the grooming command-line tool, wrote since this workspace read or
    // wrote it is read again, so a running portal sees it and does not write an older copy back over it
    // (docs/guided-setup.md, "A running portal lists approvals the grooming command-line tool records without a restart").
    if (cached && (!file || !this.seen.has(productId))) return cached;
    if (!file || !existsSync(file)) return cached ?? null;
    let snap: Snapshot;
    let text: string;
    // A file system error, such as a record that cannot be read, is passed on as it is, so the portal answers it as a
    // failed read (500 data_folder_unreadable).
    text = readGroomingRecordFile(file);
    if (cached && text === this.seen.get(productId)) return cached;
    snap = parseGroomingRecord(text, productId);
    if (this.approvals instanceof FileApprovalStore) {
      // The portal keeps items and approvals in approvals.json, which is newer than this record's copy.
      // Only what is not kept there yet (a record written before approvals.json existed) is taken from it. Reading a
      // record writes nothing: the next change writes what was taken.
      this.approvals.offer(productId, snap.approvals, this.contentOf(snap.grooming));
    } else {
      this.approvals.importProduct(productId, snap.approvals);
      this.adoptContent(snap.grooming);
    }
    this.records.set(productId, snap.grooming);
    this.seen.set(productId, text);
    return snap.grooming;
  }

  /** The content of each epic and epic map in a grooming record, by item id. */
  private contentOf(record: ProductGrooming): Array<{ id: string; content: ContentHashes }> {
    return [
      ...record.proposal.epics.map((e) => ({ id: epicItemId(e.number), content: epicHashes(e) })),
      ...record.proposal.maps.map((m) => ({ id: mapItemId(m.epic_number), content: { contentHash: hashEpicMap(parseEpicMap(m.yaml)) } })),
    ];
  }

  /**
   * Gives items kept from before content was recorded the content this record holds, so an approval that does not name
   * its content does not count for it.
   */
  private adoptContent(record: ProductGrooming): void {
    for (const { id, content } of this.contentOf(record)) this.approvals.adoptContent(record.productId, id, content);
  }

  /**
   * Makes the items agree with the record before a decision is taken on them. When they differ, for example because
   * the record was proposed again by the command-line tool, the item gets this record's content and a higher version,
   * so an earlier approval does not count for it.
   */
  private assertItemsMatchRecord(record: ProductGrooming): void {
    for (const { id, content } of this.contentOf(record)) {
      const item = this.approvals.getItem(record.productId, id);
      if (item && item.contentHash !== content.contentHash) this.approvals.putItem(record.productId, id, item.version, content);
    }
  }

  /**
   * Runs a grooming change. If it fails after changing this product's items or approvals (for example because the
   * grooming record could not be written), those items and approvals are put back as they were, so a failed request
   * changes nothing (docs/guided-setup.md, "Grooming records and recorded approvals survive a portal restart").
   */
  private keepingApprovalsOnFailure<T>(productId: string, change: () => T): T {
    this.load(productId); // so that what its record brings in is part of what is put back
    if (this.approvals instanceof FileApprovalStore) this.approvals.refreshFromDisk({ compare: true }); // and what another process stored
    const before = this.approvals.exportProduct(productId);
    try {
      return change();
    } catch (err) {
      try {
        this.approvals.restoreProduct(productId, before);
      } catch {
        // The restored approvals could not be written; the original failure is reported.
      }
      throw err;
    }
  }

  /**
   * Checks the record file itself, even when this workspace already holds a copy that matches what it last read: a
   * record another process replaced with another product's record is still not this product's grooming record.
   */
  private assertRecordOnDiskUsable(productId: string): void {
    const file = this.fileFor(productId);
    if (!file || !existsSync(file)) return;
    parseGroomingRecord(readGroomingRecordFile(file), productId);
  }

  private save(record: ProductGrooming): void {
    const file = this.fileFor(record.productId);
    if (!file || !this.dataDir) {
      this.records.set(record.productId, record);
      return;
    }
    mkdirSync(join(this.dataDir, 'grooming'), { recursive: true });
    const snap: Snapshot = {
      grooming: record,
      approvals: this.approvals.exportProduct(record.productId),
    };
    const text = `${JSON.stringify(snap, null, 2)}\n`;
    writeDataFileSync(file, text);
    this.records.set(record.productId, record);
    this.seen.set(record.productId, text);
  }

  /**
   * Runs a grooming operation while holding the approvals lock, when approvals are kept in approvals.json, so the
   * portal and the grooming command-line tool do not read and write the grooming record and approvals.json at the
   * same time (docs/guided-setup.md, "A running portal lists approvals the grooming command-line tool records without
   * a restart").
   */
  private locked<T>(fn: () => T): T {
    return this.approvals instanceof FileApprovalStore ? this.approvals.withLock(fn) : fn();
  }

  propose(opts: {
    productId: string;
    prd: string;
    team: TeamMember[];
    approval_rule: { roles: string[] };
    start_number?: number;
  }): ProductGrooming {
    return this.locked(() => this.keepingApprovalsOnFailure(opts.productId, () => this.proposeNow(opts)));
  }

  private proposeNow(opts: {
    productId: string;
    prd: string;
    team: TeamMember[];
    approval_rule: { roles: string[] };
    start_number?: number;
  }): ProductGrooming {
    assertNoSecrets({ productId: opts.productId, team: opts.team, approval_rule: opts.approval_rule });
    // A grooming record that exists but cannot be used is not overwritten by a new proposal
    // (docs/guided-setup.md, "A grooming record that cannot be read is answered plainly and is not overwritten").
    this.load(opts.productId);
    this.assertRecordOnDiskUsable(opts.productId);
    if (!opts.team.length) throw new GroomingError('grooming_invalid', ['product team is required']);
    if (!opts.approval_rule.roles.length) throw new GroomingError('grooming_invalid', ['approval_rule.roles is required']);
    // An item whose content is the same keeps its version and its approvals; changed content gets the next version.
    const proposal = proposeFromPrd(opts.prd, {
      start_number: opts.start_number,
      versionOf: (itemId, content) => this.approvals.versionFor(opts.productId, itemId, content),
    });
    if (proposal.product !== opts.productId) {
      throw new GroomingError('grooming_invalid', [`PRD product ${proposal.product} does not match ${opts.productId}`]);
    }
    for (const epic of proposal.epics) {
      const header = parseFrontMatter(epic.markdown);
      const version = typeof header.version === 'number' ? header.version : 1;
      this.approvals.putItem(opts.productId, epicItemId(epic.number), version, epicHashes(epic));
    }
    for (const map of proposal.maps) {
      const parsed = parseEpicMap(map.yaml);
      const version = typeof parsed.version === 'number' ? parsed.version : 1;
      this.approvals.putItem(opts.productId, mapItemId(map.epic_number), version, { contentHash: hashEpicMap(parsed) });
    }
    const prd = parsePrd(opts.prd);
    const record: ProductGrooming = {
      productId: opts.productId,
      team: structuredClone(opts.team),
      approval_rule: { roles: [...opts.approval_rule.roles] },
      repo: prd.repo,
      proposal,
      breakdowns: {},
    };
    this.save(record);
    return record;
  }

  /** Visible only to a member of this product's team. Other products never see this record. */
  view(productId: string, actor: string): ProductGrooming {
    const record = this.load(productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
    assertCanSeeGrooming(actor, record.team);
    return record;
  }

  peek(productId: string): ProductGrooming | null {
    return this.load(productId);
  }

  approve(opts: {
    productId: string;
    itemId: string;
    actor: string;
    version: number;
    role?: string;
  }): RecordedApproval {
    return this.locked(() => this.keepingApprovalsOnFailure(opts.productId, () => this.approveNow(opts)));
  }

  private approveNow(opts: {
    productId: string;
    itemId: string;
    actor: string;
    version: number;
    role?: string;
    /** The product's current team and approval rule, when the caller knows them (the portal). */
    current?: CurrentApprovalBasis;
  }): RecordedApproval {
    const record = this.load(opts.productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${opts.productId}`]);
    const input: ApprovalInput = { memberId: opts.actor, role: opts.role, version: opts.version };
    const rec = this.approvals.record(
      opts.productId,
      opts.itemId,
      input,
      opts.current?.team ?? record.team,
      opts.current?.approval_rule.roles ?? record.approval_rule.roles,
    );
    this.save(record);
    return rec;
  }

  approveEpic(opts: {
    productId: string;
    epicNumber: number;
    actor: string;
    role?: string;
    /** The versions the person was shown. When the epic or its map has moved on, nothing is approved. */
    shown?: { epic?: number; map?: number };
    current?: CurrentApprovalBasis;
  }): { epic: RecordedApproval; map: RecordedApproval; move_on: MoveOnCheck } {
    return this.locked(() => this.keepingApprovalsOnFailure(opts.productId, () => this.approveEpicNow(opts)));
  }

  private approveEpicNow(opts: {
    productId: string;
    epicNumber: number;
    actor: string;
    role?: string;
    shown?: { epic?: number; map?: number };
    current?: CurrentApprovalBasis;
  }): { epic: RecordedApproval; map: RecordedApproval; move_on: MoveOnCheck } {
    const record = this.load(opts.productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${opts.productId}`]);
    this.assertItemsMatchRecord(record);
    const epicId = epicItemId(opts.epicNumber);
    const mapId = mapItemId(opts.epicNumber);
    const epicItem = this.approvals.getItem(opts.productId, epicId);
    const mapItem = this.approvals.getItem(opts.productId, mapId);
    if (!epicItem || !mapItem) throw new GroomingError('item_not_found', [`epic #${opts.epicNumber} was not found`]);
    if ((opts.shown?.epic !== undefined && opts.shown.epic !== epicItem.version) || (opts.shown?.map !== undefined && opts.shown.map !== mapItem.version)) {
      throw new ApprovalError('item_version_conflict', [`epic #${opts.epicNumber} is now at version ${epicItem.version} and its map at version ${mapItem.version}; read them again before you approve them`]);
    }
    const epic = this.approveNow({
      productId: opts.productId,
      itemId: epicId,
      actor: opts.actor,
      version: epicItem.version,
      role: opts.role,
      current: opts.current,
    });
    const map = this.approveNow({
      productId: opts.productId,
      itemId: mapId,
      actor: opts.actor,
      version: mapItem.version,
      role: opts.role,
      current: opts.current,
    });
    return {
      epic,
      map,
      move_on: checkEpicMayMoveOn({
        productId: opts.productId,
        epicNumber: opts.epicNumber,
        team: opts.current?.team ?? record.team,
        requiredRoles: opts.current?.approval_rule.roles ?? record.approval_rule.roles,
        approvals: this.approvals,
      }),
    };
  }

  breakdown(productId: string, epicNumber: number, current?: CurrentApprovalBasis): Breakdown {
    return this.locked(() => {
      const record = this.load(productId);
      if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
      this.assertItemsMatchRecord(record);
      assertEpicMayMoveOn({
        productId,
        epicNumber,
        team: current?.team ?? record.team,
        requiredRoles: current?.approval_rule.roles ?? record.approval_rule.roles,
        approvals: this.approvals,
      });
      const breakdown = breakdownApprovedEpic({
        proposal: record.proposal,
        epicNumber,
        repo: record.repo,
        versionOf: (itemId, content) => this.approvals.versionFor(productId, itemId, content),
      });
      const next: ProductGrooming = { ...record, breakdowns: { ...record.breakdowns, [String(epicNumber)]: breakdown } };
      // Each story becomes an item with its content, so the team can approve exactly this story.
      return this.keepingApprovalsOnFailure(productId, () => {
        for (const story of breakdown.stories) {
          const number = storyNumber(story.ref);
          const header = parseFrontMatter(story.markdown);
          if (number) this.approvals.putItem(productId, storyItemId(number), Number(header.version), { contentHash: hashMarkdown(story.markdown, header) });
        }
        this.save(next);
        return breakdown;
      });
    });
  }

  bumpItem(productId: string, itemId: string, version: number): void {
    this.locked(() => {
      const record = this.load(productId);
      if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
      this.keepingApprovalsOnFailure(productId, () => {
        this.approvals.putItem(productId, itemId, version);
        this.save(record);
      });
    });
  }
}
