// The Ready check the portal answers (POST /api/products/:id/ready). The request brings the documents. Who approved the
// epic map, whether Rev reviewed the epic and who signed are read from the portal's own records, never from the request:
// a claim in the request that the portal has no record of is listed as unverified, and the story is not ready.
// An epic map is approved on its page, which locks that revision, or, in the older YAML format, as a grooming item.

import type { InMemoryApprovalStore } from '../approval/store.ts';
import { hashContent, hashEpicMap, hashMarkdown } from '../approval/content.ts';
import { parseFrontMatter, type EpicContext } from '../dor/validate.ts';
import { isIntentMap } from '../dor/intent-map.ts';
import { parseEpicMap } from '../epicmap/validate.ts';
import { epicItemId, itemApproved, mapItemId, storyItemId, storyNumber } from '../grooming/gate.ts';
import { epicIdOf, epicNumberIn } from '../intake/archie-result.ts';
import { fromMapOn, placeNow } from '../maps/changed-map.ts';
import { assertWithinLimits, parseLimitedJson, YamlBudget } from '../limited-yaml.ts';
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
  /** What was approved. Missing on locks from before it was recorded. */
  contentHash?: string;
  /** The epic issue its approval is for, once one was Ready with it. */
  epicIssue?: number;
  data: unknown;
}

export interface ReadyRecords {
  approvals: InMemoryApprovalStore;
  reviews: EpicReviewStore;
  /** The product's maps approved on their page, in the order they were approved. Asked only for a story of an intent map. */
  lockedMaps?: () => LockedMap[];
  /** Keeps which epic issue a map's approval is for, and answers with the one that is kept: another request may have been first. */
  tieEpic?: (mapId: string, epic: number) => number | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** A map without the field that only writes its approval down: the lock says whether it is approved. */
function agreedContent(map: Record<string, unknown>): string {
  const { approval: _approval, ...rest } = map;
  return hashContent(rest);
}

/** The maps of a request: every story brings its own copy, so each text is read once and each map is hashed once. */
class ApprovedMaps {
  private readonly texts = new Map<string, unknown>();
  private readonly agreed = new WeakMap<object, string>();
  private readonly fits = new Map<LockedMap, boolean>();
  private readonly from: ReadyRecords['lockedMaps'];
  private read?: { maps: LockedMap[]; placeNow: ReturnType<typeof placeNow> };
  constructor(from: ReadyRecords['lockedMaps']) { this.from = from; }

  /** The approved maps, read once and only for a story of an intent map. */
  private get all() {
    if (!this.read) { const maps = (this.from?.() ?? []).filter((m) => isRecord(m.data)); this.read = { maps, placeNow: placeNow(maps) }; }
    return this.read;
  }

  /** A stored revision that is not what was approved approves nothing. */
  private valid(m: LockedMap): boolean {
    let fits = this.fits.get(m);
    if (fits === undefined) this.fits.set(m, fits = m.contentHash === undefined || hashContent(m.data) === m.contentHash);
    return fits;
  }

  private says(map: object): string {
    let agreed = this.agreed.get(map);
    if (agreed === undefined) this.agreed.set(map, agreed = agreedContent(map as Record<string, unknown>));
    return agreed;
  }

  get(mapId: unknown): Record<string, unknown> | null {
    const m = this.all.maps.find((x) => x.mapId === mapId);
    return m && this.valid(m) ? m.data as Record<string, unknown> : null;
  }

  /** A map given as text: an intent map is JSON and may be large, an older one is YAML within the usual limits. */
  parse(text: string, budget: YamlBudget): unknown {
    if (!this.texts.has(text)) {
      const json = parseLimitedJson(text)?.value;
      this.texts.set(text, isIntentMap(json) ? json : parseEpicMap(text, budget));
    }
    return this.texts.get(text);
  }

  /** The approved map with this content: for an epic, which names no map. */
  same(map: Record<string, unknown>): LockedMap | null {
    return this.all.maps.find((m) => this.says(m.data as object) === this.says(map) && this.valid(m)) ?? null;
  }

  /**
   * The epic issue that the approval of this map and of the others of its epic is for: the one the last approved map names, else
   * the first that was Ready with it, else null. One approval is for one epic, so another epic cannot use it. A tie to the
   * wrong epic is put right by approving a map that names the right one.
   */
  epicOf(mapId: string): number | null {
    const mine = this.all.maps.find((m) => m.mapId === mapId);
    const epic = mine && epicIdOf(mine.data);
    const line = this.all.maps.filter((m) => m === mine || (epic !== null && epicIdOf(m.data) === epic));
    const names = line.findLast((m) => epicNumberIn(m.data) !== null && this.valid(m));
    return names ? epicNumberIn(names.data) : line.find((m) => m.epicIssue !== undefined)?.epicIssue ?? null;
  }

  tie(mapId: string, epic: number): void {
    this.all.maps.find((m) => m.mapId === mapId)!.epicIssue = epic;
  }

  /**
   * The approved map a story is checked with, when this content is approved: that of the map it names or of a later one of the
   * epic. The last one counts when the story's demo is the same there. When it is not, the story is checked where it is, and
   * `changed` keeps it from being Ready.
   */
  forStory(map: Record<string, unknown>, mapId: unknown, demo: unknown): { mapId: string; data: Record<string, unknown>; changed: string | null } | null {
    const line = typeof mapId === 'string' ? fromMapOn(this.all.maps, mapId) : [];
    const [named, last] = [line[0], line.at(-1)];
    if (!named || !last || !this.valid(named) || !this.valid(last) || !line.some((m) => this.says(m.data as object) === this.says(map) && this.valid(m))) return null;
    const known = typeof demo === 'string' && ((named.data as { demos?: Array<{ id?: unknown }> }).demos ?? []).some((d) => d?.id === demo);
    const changed = known ? this.all.placeNow(named.mapId, demo as string).reason ?? null : null;
    return { mapId: named.mapId, data: (known && changed === null ? last : named).data as Record<string, unknown>, changed };
  }
}

export function checkReady(input: unknown, product: ProductReadyRules, records: ReadyRecords): PortalReadyResult[] {
  if (input !== undefined && !Array.isArray(input)) throw new ReadyInputError(['stories must be a list']);
  const list = (input ?? []) as ReadyStoryInput[];
  if (list.length > MAX_READY_STORIES) throw new ReadyInputError([`at most ${MAX_READY_STORIES} stories in one check`]);
  // Every document in the request shares one parsing budget, so the whole check stays short.
  const budget = new YamlBudget();
  const approved = new ApprovedMaps(records.lockedMaps);
  return list.map((story, i) => {
    const r = checkSafely(story && typeof story === 'object' ? story : {}, product, records, approved, budget);
    return r.ref === '(story)' || r.ref === '(missing)' ? { ...r, ref: `(story ${i + 1})` } : r;
  });
}

/** Fields of a type nobody expected make a story not Ready; they do not fail the whole request. */
function checkSafely(...[s, product, ...rest]: Parameters<typeof checkOne>): PortalReadyResult {
  try {
    return checkOne(s, product, ...rest);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    console.error('Ready check:', err);
    return { ...checkStoryForProduct({ unreadable: 'the story, its epic or its map holds a value of the wrong type' }, product), unverified: [], ready_if_claims_hold: false };
  }
}

function checkOne(s: ReadyStoryInput, product: ProductReadyRules, records: ReadyRecords, approved: ApprovedMaps, budget: YamlBudget): PortalReadyResult {
  let header: Record<string, unknown> | undefined;
  const documents: EpicContext = {};
  try {
    assertWithinLimits(s);
    header = typeof s.markdown === 'string' ? parseFrontMatter(s.markdown, budget) : s.header;
    if (typeof s.epic === 'string') { documents.epic = parseFrontMatter(s.epic, budget); documents.epic_markdown = s.epic; }
    else if (s.epic) documents.epic = s.epic;
    if (typeof s.map === 'string') documents.map = approved.parse(s.map, budget) as never;
    else if (s.map) documents.map = s.map as never;
  } catch (err) {
    const checked = checkStoryForProduct({ header: s.header, unreadable: (err as Error).message }, product);
    return { ...checked, unverified: [], ready_if_claims_hold: false };
  }
  // Read outside the try: a data folder that cannot be read is the portal's problem, not the story's.
  if (!s.map && header?.map !== undefined) documents.map = (approved.get(header.map) ?? undefined) as never;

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
  const onPage = isIntentMap(documents.map);
  const mapApprovals = epicNumber && documents.map && !onPage ? recorded(mapItemId(epicNumber), hashEpicMap(documents.map)) : null;
  const groomed = mapApprovals !== null && itemApproved(mapApprovals, roles);
  // An intent map is approved on its page, which locks it.
  const onIts = documents.map as unknown as Record<string, unknown>;
  const place = onPage && !isEpic ? approved.forStory(onIts, header?.map, header?.demo) : null;
  const epicsOwn = onPage && isEpic ? approved.same(onIts) : null;
  const locked = epicsOwn ? onIts : place?.data ?? null;
  const changed = place?.changed ?? null;
  if (place) documents.map = place.data as never;
  const mapApproved = groomed || locked !== null;
  const approval: EpicContext['approval'] = {
    label: mapApproved ? 'epic-map:approved' : mapApprovals ? 'epic-map:proposed' : null,
    approved_version: groomed ? records.approvals.getItem(product.productId, mapItemId(epicNumber!))!.version : locked ? locked.version as number : null,
  };
  const review = epicNumber ? records.reviews.get(product.productId, epicNumber) : null;

  // A signature stands for an approval the signer gave in the portal, signed in as themselves.
  // A parsed header without its text cannot be matched with what was approved.
  const text = header && typeof s.markdown === 'string' ? hashMarkdown(s.markdown, header) : null;
  const signedItem = own ? recorded(isEpic ? epicItemId(own) : storyItemId(own), text) ?? [] : [];
  const signed: EpicContext['signed'] = (sig) => signedItem.some((a) =>
    a.memberId === sig.signer && a.role === sig.role && a.version === sig.version
    && a.contentHash !== undefined && a.contentHash === records.approvals.getItem(product.productId, isEpic ? epicItemId(own!) : storyItemId(own!))?.contentHash);

  // The team's approval of an intent map is its yes to the work of one epic, so nobody signs that work again.
  const agreedMap = locked !== null && onIts.template === 'epic-map-v3' && changed === null && epicNumber ? epicsOwn?.mapId ?? place!.mapId : null;
  let approvedFor = agreedMap === null ? null : approved.epicOf(agreedMap);
  const check = (agreed: boolean) => checkStoryForProduct({ header, ctx: { ...documents, approval, ...(review ? { review } : {}), signed, agreed } }, product);
  let agreed = agreedMap !== null && (approvedFor === null || approvedFor === epicNumber);
  let found = check(agreed);
  if (agreedMap !== null && approvedFor === null && found.ready) {
    approvedFor = records.tieEpic?.(agreedMap, epicNumber!) ?? epicNumber!;
    approved.tie(agreedMap, approvedFor);
    if (approvedFor !== epicNumber) found = check(agreed = false);
  }
  if (agreedMap !== null && !agreed) found.warnings.push(`the approval of ${agreedMap} is for epic #${approvedFor}, so epic #${epicNumber} and its stories need signatures, or a map of their own`);
  const checked = changed === null ? found : { ...found, ready: false, errors: [...found.errors, changed] };

  const unverified: string[] = [];
  if ((s.mapLabel === 'epic-map:approved' || typeof s.mapApprovedVersion === 'number')
    && (!mapApproved || (typeof s.mapApprovedVersion === 'number' && s.mapApprovedVersion !== approval.approved_version))) {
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
      agreed,
      approval: agreed ? approval : {
        label: s.mapLabel === 'epic-map:approved' || s.mapLabel === 'epic-map:proposed' ? s.mapLabel : null,
        approved_version: s.mapApprovedVersion ?? null,
      },
    },
  }, product);
  return { ...checked, unverified, ready_if_claims_hold: claimed.ready && changed === null };
}
