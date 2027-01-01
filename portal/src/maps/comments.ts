// Anchored comments on initiative and epic maps. Any product-team member may comment.
// Comments stay on the product; another team cannot read them.

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { writeDataFileSync } from '../data-folder-write.ts';
import { join } from 'node:path';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { TeamMember } from '../registry/product.ts';
import { parseDataFile } from '../kept-file.ts';

export type CommentTargetKind = 'epic' | 'slice' | 'demo' | 'dependency';

export interface CommentTarget {
  kind: CommentTargetKind;
  id: string;
}

export interface MapComment {
  id: string;
  productId: string;
  mapId: string;
  revision: number;
  target: CommentTarget;
  author: string;
  text: string;
  createdAt: string;
  sentToArchie: boolean;
}

export class CommentError extends Error {
  readonly code: 'comment_invalid' | 'comment_forbidden' | 'comment_not_found';
  readonly errors: string[];
  constructor(code: CommentError['code'], errors: string[]) {
    super(`${code}: ${errors.join('; ')}`);
    this.code = code;
    this.errors = errors;
  }
}

const KINDS = new Set<CommentTargetKind>(['epic', 'slice', 'demo', 'dependency']);
const AGENT_RE = /\[bot\]$/i;

export function isTeamMember(team: TeamMember[], actor: string): boolean {
  return team.some((m) => m.id === actor);
}

export function assertCanComment(team: TeamMember[], actor: string): void {
  if (!actor || AGENT_RE.test(actor) || !isTeamMember(team, actor)) {
    throw new CommentError('comment_forbidden', ['only a member of this product team can comment on the map']);
  }
}

function key(productId: string, mapId: string): string {
  return `${productId}::${mapId}`;
}

export class MapCommentStore {
  private comments = new Map<string, MapComment[]>();
  private readonly dataDir?: string;

  constructor(opts: { dataDir?: string } = {}) {
    this.dataDir = opts.dataDir;
  }

  private file(productId: string): string | null {
    return this.dataDir ? join(this.dataDir, 'map-comments', `${productId}.json`) : null;
  }

  private load(productId: string): void {
    const path = this.file(productId);
    if (!path) return;
    try {
      const snap = parseDataFile(readFileSync(path, 'utf8'), path) as { comments?: MapComment[] };
      for (const c of snap.comments ?? []) {
        const k = key(c.productId, c.mapId);
        const list = this.comments.get(k) ?? [];
        if (!list.some((x) => x.id === c.id)) list.push(c);
        this.comments.set(k, list);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private save(productId: string): void {
    const path = this.file(productId);
    if (!path || !this.dataDir) return;
    mkdirSync(join(this.dataDir, 'map-comments'), { recursive: true });
    const comments = [...this.comments.values()].flat().filter((c) => c.productId === productId);
    writeDataFileSync(path, JSON.stringify({ comments }, null, 2));
  }

  list(productId: string, mapId: string, team: TeamMember[], actor: string, revision?: number): MapComment[] {
    assertCanComment(team, actor);
    this.load(productId);
    const list = this.comments.get(key(productId, mapId)) ?? [];
    const filtered = revision == null ? list : list.filter((c) => (c.revision ?? 1) === revision);
    return structuredClone(filtered.map((c) => this.normalize(c)));
  }

  unsent(productId: string, mapId: string, team: TeamMember[], actor: string, revision: number): MapComment[] {
    return this.list(productId, mapId, team, actor, revision).filter((c) => !c.sentToArchie);
  }

  /** These comments, for a run that gets them again. */
  byIds(productId: string, ids: readonly string[]): MapComment[] {
    this.load(productId);
    return [...this.comments.values()].flat().filter((c) => c.productId === productId && ids.includes(c.id)).map((c) => structuredClone(c));
  }

  /** Mark only these comments sent: comments added after they were sent to Archie stay unsent. */
  markSentIds(productId: string, ids: string[]): void {
    this.load(productId);
    const want = new Set(ids);
    for (const list of this.comments.values()) {
      for (const comment of list) if (comment.productId === productId && want.has(comment.id)) comment.sentToArchie = true;
    }
    this.save(productId);
  }

  markSent(productId: string, mapId: string, revision: number): void {
    this.load(productId);
    const list = this.comments.get(key(productId, mapId)) ?? [];
    for (const comment of list) {
      if ((comment.revision ?? 1) === revision) comment.sentToArchie = true;
    }
    this.save(productId);
  }

  /** Comments not sent to Archie yet go on to the map's next revision, so that they can still be sent. */
  carryUnsent(productId: string, mapId: string, from: number, to: number): void {
    this.load(productId);
    const moved = (this.comments.get(key(productId, mapId)) ?? []).filter((c) => (c.revision ?? 1) === from && !c.sentToArchie);
    for (const comment of moved) comment.revision = to;
    if (moved.length) this.save(productId);
  }

  add(opts: {
    productId: string;
    mapId: string;
    team: TeamMember[];
    actor: string;
    target: CommentTarget;
    text: string;
    revision?: number;
  }): MapComment {
    assertCanComment(opts.team, opts.actor);
    assertNoSecrets({ text: opts.text, target: opts.target, actor: opts.actor });
    const kind = opts.target?.kind;
    const id = String(opts.target?.id ?? '').trim();
    const text = String(opts.text ?? '').trim();
    const errors: string[] = [];
    if (!KINDS.has(kind)) errors.push('target.kind must be epic, slice, demo, or dependency');
    if (!id) errors.push('target.id is required');
    if (!text) errors.push('comment text is required');
    if (text.length > 2000) errors.push('comment text must be at most 2000 characters');
    if (errors.length) throw new CommentError('comment_invalid', errors);
    this.load(opts.productId);
    const comment: MapComment = {
      id: randomUUID(),
      productId: opts.productId,
      mapId: opts.mapId,
      revision: opts.revision && opts.revision > 0 ? opts.revision : 1,
      target: { kind, id },
      author: opts.actor,
      text,
      createdAt: new Date().toISOString(),
      sentToArchie: false,
    };
    const k = key(opts.productId, opts.mapId);
    const list = this.comments.get(k) ?? [];
    list.push(comment);
    this.comments.set(k, list);
    this.save(opts.productId);
    return structuredClone(comment);
  }

  private normalize(comment: MapComment): MapComment {
    return {
      ...comment,
      revision: comment.revision ?? 1,
      sentToArchie: Boolean(comment.sentToArchie),
    };
  }
}
