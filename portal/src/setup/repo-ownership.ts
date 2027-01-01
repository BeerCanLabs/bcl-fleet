// Proof that an existing repo belongs to a product's team (docs/guided-setup.md, "When a new product's repo already
// exists"). The portal gives the signed-in person a one-time code for one product and one repo. Someone with admin
// permission on the repo opens an issue there with the code in it. Flo's onboard-product tools read the issue and the
// author's permission on GitHub; the portal sends them only the code's hash, so a code they bring back was not made up. That its author may do so is what the tools
// report; the tools that change a repo check it again themselves.
//
// This also holds each product's mark: a random value Flo puts on a repo she makes for the product, so that a later try
// knows her own repo from someone else's. Neither is ever part of the product record or of an answer to the browser.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from '../data-folder-write.ts';
import type { Product, RepoOwnershipRecord } from '../registry/product.ts';
import { parseDataFile } from '../kept-file.ts';

/** How long a code can be used. A repo admin is often someone else, who needs time to answer. */
export const CODE_LIFETIME_MS = 24 * 60 * 60_000;
/** A run started just before the end still finishes, so an expired code is kept a little longer before it is dropped. */
const KEPT_AFTER_MS = 24 * 60 * 60_000;

interface Challenge {
  productId: string;
  repo: string;
  principal: string;
  codeSha256: string;
  issuedAt: string;
  expiresAt: string;
  /** With the code it was said what Flo does in the repo for the product's board. */
  toldBoard?: true;
}

/** What Flo's tools get to check a code with. Never the code. */
export interface OwnershipCheck {
  code_sha256: string;
  issued_at: string;
  expires_at: string;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function asCheck(c: { codeSha256: string; issuedAt: string; expiresAt: string }): OwnershipCheck {
  return { code_sha256: c.codeSha256, issued_at: c.issuedAt, expires_at: c.expiresAt };
}

export function sameRepo(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

/**
 * The product's recorded proof for this repo, as Flo's tools check it again before they change the repo. A proof for
 * another repo counts for nothing, and neither does one by someone who may only write: changing a repo takes an admin.
 */
export function provenCheck(p: Product, repo: string): OwnershipCheck | undefined {
  return p.repoOwnership && sameRepo(p.repoOwnership.repo, repo) && p.repoOwnership.permission !== 'write' ? asCheck(p.repoOwnership) : undefined;
}

export class RepoOwnership {
  private marks = new Map<string, string>();
  private challenges: Challenge[] = [];
  private readonly file?: string;
  private readonly now: () => number;

  constructor(opts: { dataDir?: string; now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    if (!opts.dataDir) return;
    mkdirSync(opts.dataDir, { recursive: true });
    this.file = join(opts.dataDir, 'repo-ownership.json');
    try {
      const snap = parseDataFile(readFileSync(this.file, 'utf8'), this.file) as { marks?: Record<string, string>; challenges?: Challenge[] };
      this.marks = new Map(Object.entries(snap.marks ?? {}));
      this.challenges = snap.challenges ?? [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(): void {
    if (this.file) writeDataFileSync(this.file, JSON.stringify({ marks: Object.fromEntries(this.marks), challenges: this.challenges }, null, 2));
  }

  /** The product's mark, made the first time it is asked for. */
  mark(productId: string): string {
    let mark = this.marks.get(productId);
    if (!mark) {
      mark = randomBytes(12).toString('hex');
      this.marks.set(productId, mark);
      this.save();
    }
    return mark;
  }

  /** A new code for this product, repo and person. An earlier one they had for the same repo stops working. */
  issue(productId: string, repo: string, principal: string, toldBoard = false): { code: string; expiresAt: string } {
    const now = this.now();
    // The product id is in the code, so whoever posts it can see which product they vouch for.
    const code = `fleet-owner-${productId}-${randomBytes(16).toString('hex')}`;
    const challenge: Challenge = {
      productId, repo, principal, codeSha256: sha256(code),
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + CODE_LIFETIME_MS).toISOString(),
      ...(toldBoard ? { toldBoard: true as const } : {}),
    };
    this.challenges = this.challenges.filter((c) => !this.isFor(c, productId, repo, principal) && Date.parse(c.expiresAt) + KEPT_AFTER_MS > now);
    this.challenges.push(challenge);
    this.save();
    return { code, expiresAt: challenge.expiresAt };
  }

  private isFor(c: Challenge, productId: string, repo: string, principal: string): boolean {
    return c.productId === productId && sameRepo(c.repo, repo) && c.principal === principal;
  }

  /** The check for the code this person holds for this product and repo, while it has not expired. */
  open(productId: string, repo: string, principal: string): OwnershipCheck | undefined {
    const c = this.challenges.find((x) => this.isFor(x, productId, repo, principal));
    return c && Date.parse(c.expiresAt) > this.now() ? asCheck(c) : undefined;
  }

  /** Whether the code of this check was given out with what Flo does for the product's board. */
  told(check: OwnershipCheck | undefined): boolean {
    return Boolean(check && this.challenges.some((c) => c.codeSha256 === check.code_sha256 && c.toldBoard));
  }

  /**
   * Checks the code Flo's tool read on GitHub. It counts only for the product, repo and person it was given to, and once:
   * `spend` ends it when the proof is recorded, so two people who look at the same run see the same result. The time limit was checked when the run started, and the tool checks that the issue was opened in time.
   */
  accept(productId: string, repo: string, principal: string, seen: { login: string; issue: number; code: string; permission?: 'write' }): RepoOwnershipRecord | null {
    const c = this.challenges.find((x) => this.isFor(x, productId, repo, principal));
    if (!c || !same(sha256(seen.code), c.codeSha256)) return null;
    return {
      repo: c.repo, provenBy: principal, githubLogin: seen.login, issue: seen.issue, provenAt: new Date(this.now()).toISOString(),
      codeSha256: c.codeSha256, issuedAt: c.issuedAt, expiresAt: c.expiresAt,
      ...(seen.permission === 'write' ? { permission: 'write' as const } : {}), ...(c.toldBoard ? { toldBoard: true as const } : {}),
    };
  }

  /** The code behind a recorded proof is used up. */
  spend(record: RepoOwnershipRecord): void {
    const left = this.challenges.filter((c) => c.codeSha256 !== record.codeSha256);
    if (left.length === this.challenges.length) return;
    this.challenges = left;
    this.save();
  }

  /** Whether this is the code of a proof already recorded, for a result that is read twice. */
  static matches(record: RepoOwnershipRecord | undefined, repo: string, code: string): boolean {
    return Boolean(record && sameRepo(record.repo, repo) && same(sha256(code), record.codeSha256));
  }
}

export type RepoQuestion = { kind: 'exists' | 'not-proven' | 'claimed' | 'protect' | 'prove'; repo: string; tried?: true;
  /** One GitHub sign-in of a repo admin answers it, on this page. No code is needed then. */
  signIn?: string;
  /** What Flo then does in the repo for the product's board: answering is the yes for it. */
  board?: string };

/**
 * What the product team still has to say about the product's repo, or null. `exists`: the planned repo is there and
 * Flo did not make it. `not-proven`: a code was checked and did not prove it. `claimed`: another product has it.
 * `protect`: someone said yes to protecting an existing repo that is not proven to be theirs yet. `prove`: a repo
 * that was there is not registered until someone who may write to it says so there; `tried` when a check did not show it.
 */
export function repoQuestion(p: Product): RepoQuestion | null {
  const report = p.flowRun?.onboarding?.report;
  const planned = p.flowRun?.onboarding?.planned?.repo;
  // A repo added to a brand-new product that has its own is asked about like one of an existing product.
  if (p.kind === 'new' && !(p.repos.length && p.reposToProve?.length)) {
    if (p.repos.length || !planned || p.flowRun?.state !== 'failed') return null;
    if (report?.stopped === 'repo_exists') return { kind: 'exists', repo: planned };
    if (report?.stopped === 'ownership_not_proven') return { kind: 'not-proven', repo: planned };
    if (report?.stopped === 'repo_claimed') return { kind: 'claimed', repo: planned };
    return null;
  }
  const asked = p.reposToProve?.[0];
  if (asked) {
    if (report?.stopped === 'repo_claimed') return { kind: 'claimed', repo: asked };
    return { kind: 'prove', repo: asked, ...(report?.stopped === 'ownership_not_proven' ? { tried: true as const } : {}) };
  }
  const yes = p.branchProtectionYes;
  if (!yes || p.branchProtected) return null;
  // Also when it was proven before: the issue may be gone, or its author no longer an admin.
  if (report?.stopped === 'ownership_not_proven') return { kind: 'not-proven', repo: yes.repo };
  return provenCheck(p, yes.repo) ? null : { kind: 'protect', repo: yes.repo };
}
