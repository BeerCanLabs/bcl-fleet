// Per-product grooming workspace. A second product team cannot read another product's records.

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { FileApprovalStore, InMemoryApprovalStore, type RecordedApproval } from '../approval/store.ts';
import type { ApprovalInput, TeamMember } from '../approval/count.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { parseFrontMatter } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { breakdownApprovedEpic, type Breakdown } from './breakdown.ts';
import { assertCanSeeGrooming, assertEpicMayMoveOn, checkEpicMayMoveOn, epicItemId, mapItemId, type MoveOnCheck } from './gate.ts';
import { parsePrd } from './prd.ts';
import { proposeFromPrd, type Proposal } from './propose.ts';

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
  approvals: { items: Array<{ productId: string; id: string; version: number }>; approvals: Record<string, RecordedApproval[]> };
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

  private load(productId: string): ProductGrooming | null {
    const cached = this.records.get(productId);
    if (cached) return cached;
    const file = this.fileFor(productId);
    if (!file || !existsSync(file)) return null;
    const snap = JSON.parse(readFileSync(file, 'utf8')) as Snapshot;
    if (snap.grooming.productId !== productId) return null;
    if (this.approvals instanceof FileApprovalStore) {
      // The portal keeps items and approvals in approvals.json, which is newer than this record's copy.
      // Only what is not kept there yet (a record written before approvals.json existed) is taken from it.
      this.approvals.adoptMissing(productId, snap.approvals);
    } else {
      this.approvals.importProduct(productId, snap.approvals);
    }
    this.records.set(productId, snap.grooming);
    return snap.grooming;
  }

  /**
   * Runs a grooming change. If it fails after changing this product's items or approvals (for example because the
   * grooming record could not be written), those items and approvals are put back as they were, so a failed request
   * changes nothing (docs/guided-setup.md, "Grooming records and recorded approvals survive a portal restart").
   */
  private keepingApprovalsOnFailure<T>(productId: string, change: () => T): T {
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
    const tmp = file + '.tmp';
    writeFileSync(tmp, `${JSON.stringify(snap, null, 2)}\n`);
    renameSync(tmp, file);
    this.records.set(record.productId, record);
  }

  propose(opts: {
    productId: string;
    prd: string;
    team: TeamMember[];
    approval_rule: { roles: string[] };
    start_number?: number;
  }): ProductGrooming {
    return this.keepingApprovalsOnFailure(opts.productId, () => this.proposeNow(opts));
  }

  private proposeNow(opts: {
    productId: string;
    prd: string;
    team: TeamMember[];
    approval_rule: { roles: string[] };
    start_number?: number;
  }): ProductGrooming {
    assertNoSecrets({ productId: opts.productId, team: opts.team, approval_rule: opts.approval_rule });
    if (!opts.team.length) throw new GroomingError('grooming_invalid', ['product team is required']);
    if (!opts.approval_rule.roles.length) throw new GroomingError('grooming_invalid', ['approval_rule.roles is required']);
    const proposal = proposeFromPrd(opts.prd, { start_number: opts.start_number });
    if (proposal.product !== opts.productId) {
      throw new GroomingError('grooming_invalid', [`PRD product ${proposal.product} does not match ${opts.productId}`]);
    }
    for (const epic of proposal.epics) {
      const header = parseFrontMatter(epic.markdown);
      const version = typeof header.version === 'number' ? header.version : 1;
      this.approvals.putItem(opts.productId, epicItemId(epic.number), version);
    }
    for (const map of proposal.maps) {
      const parsed = parseEpicMap(map.yaml);
      const version = typeof parsed.version === 'number' ? parsed.version : 1;
      this.approvals.putItem(opts.productId, mapItemId(map.epic_number), version);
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
    return this.keepingApprovalsOnFailure(opts.productId, () => this.approveNow(opts));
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
    current?: CurrentApprovalBasis;
  }): { epic: RecordedApproval; map: RecordedApproval; move_on: MoveOnCheck } {
    return this.keepingApprovalsOnFailure(opts.productId, () => this.approveEpicNow(opts));
  }

  private approveEpicNow(opts: {
    productId: string;
    epicNumber: number;
    actor: string;
    role?: string;
    current?: CurrentApprovalBasis;
  }): { epic: RecordedApproval; map: RecordedApproval; move_on: MoveOnCheck } {
    const record = this.load(opts.productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${opts.productId}`]);
    const epicId = epicItemId(opts.epicNumber);
    const mapId = mapItemId(opts.epicNumber);
    const epicItem = this.approvals.getItem(opts.productId, epicId);
    const mapItem = this.approvals.getItem(opts.productId, mapId);
    if (!epicItem || !mapItem) throw new GroomingError('item_not_found', [`epic #${opts.epicNumber} was not found`]);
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
    const record = this.load(productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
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
    });
    const next: ProductGrooming = { ...record, breakdowns: { ...record.breakdowns, [String(epicNumber)]: breakdown } };
    this.save(next);
    return breakdown;
  }

  bumpItem(productId: string, itemId: string, version: number): void {
    const record = this.load(productId);
    if (!record) throw new GroomingError('grooming_not_found', [`no grooming for ${productId}`]);
    this.keepingApprovalsOnFailure(productId, () => {
      this.approvals.putItem(productId, itemId, version);
      this.save(record);
    });
  }
}
