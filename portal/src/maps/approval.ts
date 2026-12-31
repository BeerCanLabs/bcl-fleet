// Whether an epic map is approved, for the agents that act on it: Archie before he writes its stories, and Flo
// (docs/flow-handoff.md, "Stories of an approved intent map"). The approval is the lock made on the map's page.

import { hashContent } from '../approval/content.ts';
import type { MapLock } from './lock.ts';
import type { MapRevision } from './revisions.ts';

export interface MapApproval {
  productId: string;
  map: string;
  approved: boolean;
  /** Why it is not approved, in plain words. */
  reason?: string;
  /** The approved revision, or the current one when none is approved. */
  revision: number | null;
  contentHash: string | null;
  /** The epic's issue number when the map says one. */
  epicNumber: number | null;
  approvedBy?: string;
  /** The person's own AI that sent the approval, because they told it to. */
  throughAi?: string;
  role?: string;
  approvedAt?: string;
  /** The approved map itself, only when it is approved: Flo's tool saves it in the repo, and Archie's compares it with the file there. */
  data?: unknown;
}

/** `revisions`: every stored revision of the map, oldest first. */
export function mapApproval(productId: string, map: string, lock: MapLock | null, revisions: MapRevision[], unstored?: unknown): MapApproval {
  const current = revisions.at(-1);
  const shown = lock ? revisions.find((r) => r.revision === lock.revision) : current;
  const data = shown?.data ?? unstored;
  const number = (data as { epic?: { number?: unknown } } | undefined)?.epic?.number;
  const about = {
    productId, map, revision: lock?.revision ?? current?.revision ?? null, contentHash: data === undefined ? null : hashContent(data),
    epicNumber: typeof number === 'number' ? number : null,
  };
  const no = (reason: string): MapApproval => ({ ...about, approved: false, reason });
  if (!lock) return no('The team has not approved this map on its page yet.');
  if (!shown || (lock.contentHash !== undefined && lock.contentHash !== about.contentHash)) return no('The stored map is not the one the team approved.');
  if (current!.revision !== lock.revision) return no(`The team approved revision ${lock.revision}, and there is a newer one, ${current!.revision}.`);
  return { ...about, approved: true, approvedBy: lock.approvedBy, ...(lock.throughAi ? { throughAi: lock.throughAi } : {}), role: lock.role, approvedAt: lock.lockedAt, data };
}
