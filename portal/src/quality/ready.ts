// The Ready check the portal answers (POST /api/products/:id/ready). The request brings the documents. Who approved the
// epic map, whether Rev reviewed the epic and who signed are read from the portal's own records, never from the request:
// a claim in the request that the portal has no record of is listed as unverified, and the story is not ready.
// An epic map is approved on its page, which locks that revision, or, in the older YAML format, as a grooming item.

import type { InMemoryApprovalStore } from '../approval/store.ts';
import { hashContent, hashEpicMap, hashMarkdown } from '../approval/content.ts';
import { parseFrontMatter, type EpicContext } from '../dor/validate.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { epicItemId, itemApproved, mapItemId, storyItemId, storyNumber } from '../grooming/gate.ts';
import { assertWithinLimits, YamlBudget } from '../limited-yaml.ts';
import type { EpicReviewStore } from './epic-reviews.ts';
import { checkStoryForProduct, type ProductReadyRules, type StoryReadyResult } from './loop.ts';

/** The most stories one Ready check takes. */
export const MAX_READY_STORIES = 100;

export interface ReadyStoryInput {
  markdown?: string;
  header?: Record<string, unknown>;
  epic?: string | Record<string, unknown>;
  map?: string | Record<string, unknown>;
  /** What the caller believes. Compared with the portal's records, never trusted. */
  mapLabel?: string;
  mapApprovedVersion?: number | null;
  epicReview?: { outcome: string; text_sha256: string; author: string };
}

export interface PortalReadyResult extends StoryReadyResult {
  /** Claims in the request the portal has no record of. */
  unverified: string[];
  /** Whether the story would be ready if every unverified claim were true. For people to act on, not a decision. */
  ready_if_claims_hold: boolean;
}

export class ReadyInputError extends Error {
  readonly code = 'ready_invalid';
  readonly errors: string[];
  constructor(errors: string[]) { super(`ready_invalid: ${errors.join('; ')}`); this.errors = errors; }
}

/** An epic map the team approved on its page: the locked revision, as it is stored. */
export interface LockedMap {
  mapId: string;
  revision: number;
  /** What was approved. Missing on locks from before it was recorded. */
  contentHash?: string;
  data: unknown;
}

export interface ReadyRecords {
  approvals: InMemoryApprovalStore;
  reviews: EpicReviewStore;
  lockedMaps?: LockedMap[];
}

/** A map without the field that only writes its approval down: the lock says whether it is approved. */
function agreedContent(map: unknown): string {
  const { approval: _approval, ...rest } = map as Record<string, unknown>;
  return hashContent(rest);
}

export function checkReady(input: unknown, product: ProductReadyRules, records: ReadyRecords): PortalReadyResult[] {
  if (input !== undefined && !Array.isArray(input)) throw new ReadyInputError(['stories must be a list']);
  const list = (input ?? []) as ReadyStoryInput[];
  if (list.length > MAX_READY_STORIES) throw new ReadyInputError([`at most ${MAX_READY_STORIES} stories in one check`]);
  // Every document in the request shares one parsing budget, so the whole check stays short.
  const budget = new YamlBudget();
  // A stored revision that is not what was approved approves nothing.
  const locked = (records.lockedMaps ?? []).filter((m) => isRecord(m.data) && (m.contentHash === undefined || hashContent(m.data) === m.contentHash));
  return list.map((story, i) => {
    const r = checkOne(story && typeof story === 'object' ? story : {}, product, { ...records, lockedMaps: locked }, budget);
    return r.ref === '(story)' || r.ref === '(missing)' ? { ...r, ref: `(story ${i + 1})` } : r;
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function checkOne(s: ReadyStoryInput, product: ProductReadyRules, records: ReadyRecords, budget: YamlBudget): PortalReadyResult {
  let header: Record<string, unknown> | undefined;
  const documents: EpicContext = {};
  try {
    assertWithinLimits(s);
    header = typeof s.markdown === 'string' ? parseFrontMatter(s.markdown, budget) : s.header;
    if (typeof s.epic === 'string') { documents.epic = parseFrontMatter(s.epic, budget); documents.epic_markdown = s.epic; }
    else if (s.epic) documents.epic = s.epic;
    if (typeof s.map === 'string') documents.map = parseEpicMap(s.map, budget);
    else if (s.map) documents.map = s.map as never;
    else if (header?.map !== undefined) documents.map = records.lockedMaps?.find((m) => m.mapId === header!.map)?.data as never;
  } catch (err) {
    const checked = checkStoryForProduct({ header: s.header, unreadable: (err as Error).message }, product);
    return { ...checked, unverified: [], ready_if_claims_hold: false };
  }

  const isEpic = header?.kind === 'epic';
  const own = storyNumber(isEpic ? header?.number : header?.ref);
  const epicNumber = isEpic ? own : storyNumber(header?.epic);
  const roles = product.config.approval_rule.roles;
  // Approvals count only for the content that was approved, so a document that says something else has none.
  const recorded = (itemId: string, documentHash: string | null) => {
    const item = records.approvals.getItem(product.productId, itemId);
    if (!item || !documentHash || (item.documentHash ?? item.contentHash) !== documentHash) return null;
    return records.approvals.list(product.productId, itemId, product.team, roles);
  };

  // The map's approval: the same count the breakdown gate uses.
  const mapApprovals = epicNumber && documents.map ? recorded(mapItemId(epicNumber), hashEpicMap(documents.map)) : null;
  const groomed = mapApprovals !== null && itemApproved(mapApprovals, roles);
  // Or the team approved this content on the map's page, which locked it.
  const lock = isRecord(documents.map) ? records.lockedMaps?.find((m) => (header?.map === undefined || m.mapId === header.map) && agreedContent(m.data) === agreedContent(documents.map)) : undefined;
  const mapApproved = groomed || lock !== undefined;
  const approval: EpicContext['approval'] = {
    label: mapApproved ? 'epic-map:approved' : mapApprovals ? 'epic-map:proposed' : null,
    approved_version: groomed ? records.approvals.getItem(product.productId, mapItemId(epicNumber!))!.version : lock ? (lock.data as { version: number }).version : null,
  };
  const review = epicNumber ? records.reviews.get(product.productId, epicNumber) : null;

  // A signature stands for an approval the signer gave in the portal, signed in as themselves.
  // A parsed header without its text cannot be matched with what was approved.
  const text = header && typeof s.markdown === 'string' ? hashMarkdown(s.markdown, header) : null;
  const signedItem = own ? recorded(isEpic ? epicItemId(own) : storyItemId(own), text) ?? [] : [];
  const signed: EpicContext['signed'] = (sig) => signedItem.some((a) =>
    a.memberId === sig.signer && a.role === sig.role && a.version === sig.version
    && a.contentHash !== undefined && a.contentHash === records.approvals.getItem(product.productId, isEpic ? epicItemId(own!) : storyItemId(own!))?.contentHash);

  const checked = checkStoryForProduct({ header, ctx: { ...documents, approval, ...(review ? { review } : {}), signed } }, product);

  const unverified: string[] = [];
  if ((s.mapLabel === 'epic-map:approved' || typeof s.mapApprovedVersion === 'number')
    && (!mapApproved || (typeof s.mapApprovedVersion === 'number' && ![approval.approved_version, lock?.revision].includes(s.mapApprovedVersion)))) {
    unverified.push('the epic map approval in the request is not recorded in the portal for this map');
  }
  if (s.epicReview && (!review || review.outcome !== s.epicReview.outcome || review.text_sha256 !== s.epicReview.text_sha256)) {
    unverified.push('the epic review in the request was not recorded in the portal by Rev');
  }
  for (const sig of Array.isArray(header?.signatures) ? header.signatures as Array<Record<string, unknown> | null> : []) {
    if (sig && !signed({ signer: String(sig.signer ?? ''), role: String(sig.role ?? ''), version: Number(sig.version) })) {
      unverified.push(`the signature by ${String(sig.signer ?? '(none)').slice(0, 100)} as ${String(sig.role ?? '(none)').slice(0, 64)} has no matching approval of this text in the portal`);
    }
  }
  const claimed = checked.ready || !unverified.length ? checked : checkStoryForProduct({
    header,
    ctx: {
      ...documents,
      ...(s.epicReview ? { review: s.epicReview } : {}),
      approval: {
        label: s.mapLabel === 'epic-map:approved' || s.mapLabel === 'epic-map:proposed' ? s.mapLabel : null,
        approved_version: s.mapApprovedVersion ?? null,
      },
    },
  }, product);
  return { ...checked, unverified, ready_if_claims_hold: claimed.ready };
}
