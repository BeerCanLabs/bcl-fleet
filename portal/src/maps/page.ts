// Portal pages that host the interactive maps and the team comment loop.

import type { PageLinks } from '../../../packages/map-design-system/src/render.ts';
import { escapeHtml } from '../ui/html.ts';
import type { DraftRevision, DraftStore } from '../intake/drafts.ts';
import { holdsDecisionAuthority } from '../approval/authority.ts';
import type { TeamMember } from '../registry/product.ts';
import { mapPage } from './map-page.ts';
import { mapDrawer } from './draw.ts';
import { getCatalogMap, type CatalogMap } from './catalog.ts';
import { changesMap, listProductMaps, parentProductInitiative, resolveProductMap } from './resolve.ts';
import type { MapProgress } from './progress.ts';
import { progressLine } from './progress-page.ts';
import { MapLockStore, type MapLock } from './lock.ts';
import { MapRevisionStore, RevisionError, revisionMap, type MapRevision } from './revisions.ts';

/**
 * For drafts from before their links were kept: the stored epic map id for an epic on an initiative map Archie returned, when the epic's epic_map names
 * a file other than the stored id. Matches Archie's epic_map name, then epic number, then position.
 */
function linkedEpicMapId(
  draft: DraftRevision | null,
  epic: { epic_map?: string; number?: number },
  index: number,
): string | null {
  if (!draft || draft.runner !== 'factory' || !draft.initiative) return null;
  const stem = (v: unknown) => String(v ?? '').replace(/^.*\//, '').replace(/\.json$/i, '');
  const ref = stem(epic.epic_map);
  const cards = ((draft.initiative as unknown as { epics?: Array<{ epic_map?: string; number?: number }> }).epics ?? []);
  const card = cards.find((c) => ref && stem(c.epic_map) === ref) ?? cards[index];
  const byNumber = typeof epic.number === 'number' ? draft.maps.find((m) => m.epicNumber === epic.number) : undefined;
  const found = byNumber ?? (card && typeof card.number === 'number' ? draft.maps.find((m) => m.epicNumber === card.number) : undefined)
    ?? draft.maps[cards.indexOf(card ?? {})];
  return found ? `epic-${found.epicNumber}` : null;
}

export function mapsIndexPage(opts: {
  productId: string;
  productName: string;
  actor: string;
  drafts?: DraftStore;
  locks?: MapLockStore;
  /** An epic map's title as its revision that counts now has it. */
  titleOf?: (mapId: string, data: unknown) => string;
  /** What the demos of each approved map have come to. */
  progress?: Map<string, MapProgress>;
}): string {
  const maps = listProductMaps(opts.productId, opts.drafts);
  const locks = opts.locks?.list(opts.productId) ?? [];
  const items = maps.map((m) => {
    const kind = m.map.kind === 'initiative-map' ? 'Initiative map' : 'Epic map';
    const lock = m.map.kind === 'epic-map' ? opts.locks?.get(opts.productId, m.mapId) : null;
    const progress = opts.progress?.get(m.mapId);
    const status = lock ? ` · locked at revision ${lock.revision}${progress ? ` · <a href="/ui/demos/${escapeHtml(opts.productId)}/${escapeHtml(m.mapId)}">${escapeHtml(progressLine(progress))}</a>` : ''}` : '';
    const of = m.map.kind === 'epic-map' ? changesMap(m.mapId, maps, locks) : null;
    const changed = of ? ` · ${lock ? 'approved' : 'proposed'} change to <a href="/ui/products/${escapeHtml(opts.productId)}/maps/${escapeHtml(of)}">${escapeHtml(of)}</a>` : '';
    return `<li><a href="/ui/products/${escapeHtml(opts.productId)}/maps/${escapeHtml(m.mapId)}">${escapeHtml(m.map.kind === 'epic-map' && opts.titleOf ? opts.titleOf(m.mapId, m.data) : m.map.title)}</a> · ${kind}${changed}${status}</li>`;
  }).join('');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Maps · ${escapeHtml(opts.productName)}</title>
  <style>
    body { font: 15px/1.45 system-ui, sans-serif; max-width: 880px; margin: 2rem auto; padding: 0 1rem; color: #1c1917; }
    a { color: #0f766e; }
  </style>
</head>
<body>
  <p><a href="/ui/products/${escapeHtml(opts.productId)}">Back to the product</a> · <a href="/ui/setup/product">Set up a product</a></p>
  <h1>Maps for ${escapeHtml(opts.productName)}</h1>
  <p>Signed in as ${escapeHtml(opts.actor)}. Open a map to review it. Any team member can comment on epics, slices, demos, and dependencies. Send those comments to Archie to publish a revised epic map. Only a team member whose role holds decision authority can approve the revision the team agreed on. Approval locks that stored revision. Then a team member whose role holds decision authority tells Flo to go. Review stays in this portal.</p>
  ${maps.length ? `<ul>${items}</ul>` : '<p class="no-maps">No maps are published yet.</p>'}
</body>
</html>
`;
}

function revisionHref(productId: string, mapId: string, revision: number, current: number): string {
  if (revision === current) return `/ui/products/${productId}/maps/${mapId}`;
  return `/ui/products/${productId}/maps/${mapId}/revisions/${revision}`;
}

function revisionLinks(
  productId: string,
  mapId: string,
  viewing: MapRevision,
  history: MapRevision[],
  current: number,
  locked: boolean,
  initiative = false,
): PageLinks['revision'] {
  return {
    viewing: viewing.revision,
    current,
    summary: viewing.summary,
    history: history.map((item) => ({
      revision: item.revision,
      href: revisionHref(productId, mapId, item.revision, current),
      current: item.revision === current,
    })),
    canSend: viewing.revision === current && !locked && !initiative,
  };
}

function lockedData(data: unknown, lock: MapLock | null): unknown {
  if (!lock || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const next = structuredClone(data) as { approval?: { required?: boolean; state?: string } };
  next.approval = { required: true, state: 'approved' };
  return next;
}

/**
 * The approved map with what its demos have come to, in the fields the skill draws: a check on a done demo, and a sign on one that is being built
 * or waits. Only for drawing. What is stored, sent to Archie and compared stays as it was approved.
 */
export function withProgress(data: unknown, progress: MapProgress | undefined): unknown {
  const map = data as { template?: unknown; demos?: unknown } | null;
  if (!progress || !map || (map.template !== 'epic-map-v3' && map.template !== 'epic-map-v4') || !Array.isArray(map.demos)) return data;
  const states = new Map(progress.demos.map((d) => [d.demo, d]));
  return {
    ...map,
    demos: map.demos.map((demo: unknown) => {
      if (!demo || typeof demo !== 'object' || Array.isArray(demo)) return demo;
      // A map never says itself how far its demos are; the portal's records do.
      const { completed: _c, progress: _p, sign_off: _s, ...rest } = demo as Record<string, unknown>;
      const now = states.get(String(rest.id)), since = now?.since ? { since: now.since } : {};
      if (now?.state === 'done') {
        const by = now.signed_off;
        return { ...rest, completed: true, ...(by ? { sign_off: { by: by.by.kind === 'agent' ? `the agent ${by.by.id}` : by.by.id, at: by.at, ...(by.delegation ? { on_behalf_of: 'the team' } : {}), ...(by.note.trim() ? { note: by.note } : {}) } } : {}) };
      }
      if (now?.state === 'in_progress') return { ...rest, progress: { state: 'in_progress', ...since } };
      if (now?.state === 'waiting') return { ...rest, progress: { state: 'waiting', waiting_on: now.waiting_on ?? 'nobody yet', reason: now.reason ?? 'The demo page says more.', ...since } };
      return rest;
    }),
  };
}

export async function renderPortalMap(opts: {
  productId: string;
  mapId: string;
  actor: string;
  revision?: number;
  revisions?: MapRevisionStore;
  drafts?: DraftStore;
  locks?: MapLockStore;
  team?: TeamMember[];
  authorityRoles?: string[];
  /** While Archie's start is not confirmed: the button that sends the comments is "Try again", or there is none. */
  send?: 'retry' | 'none';
  /** How far the demos of this approved map are. */
  progress?: MapProgress | undefined;
}): Promise<string | null> {
  const found = resolveProductMap({ productId: opts.productId, mapId: opts.mapId, drafts: opts.drafts });
  if (!found) return null;
  const revisions = opts.revisions ?? new MapRevisionStore();
  const lock = found.map.kind === 'epic-map' ? opts.locks?.get(opts.productId, opts.mapId) ?? null : null;
  let data = found.data;
  let revision: MapRevision | null = null;
  let history: MapRevision[] = [];
  const storedInitiative = found.map.kind === 'initiative-map' && revisions.has(opts.productId, opts.mapId);
  if (found.map.kind === 'epic-map' || storedInitiative) {
    history = storedInitiative ? revisions.stored(opts.productId, opts.mapId) : revisions.list(opts.productId, opts.mapId, found.data);
    const current = history[history.length - 1]!;
    revision = opts.revision == null ? current
      : storedInitiative ? history.find((r) => r.revision === opts.revision) ?? null
      : revisions.get(opts.productId, opts.mapId, opts.revision, found.data);
    if (!revision) throw new RevisionError('revision_not_found', [`revision ${opts.revision} is not available`]);
    data = lockedData(revision.data, lock && revision.revision === lock.revision ? lock : null);
  }
  const currentRevision = history[history.length - 1]?.revision;
  const viewingCurrent = Boolean(revision && revision.revision === currentRevision);
  const links: PageLinks = {
    mapsHref: `/ui/products/${opts.productId}/maps`,
    comments: {
      productId: opts.productId,
      mapId: opts.mapId,
      actor: opts.actor,
      commentsUrl: revision
        ? `/api/products/${opts.productId}/maps/${opts.mapId}/comments?revision=${revision.revision}`
        : `/api/products/${opts.productId}/maps/${opts.mapId}/comments`,
      sendUrl: revision && viewingCurrent && !lock && found.map.kind === 'epic-map'
        ? `/api/products/${opts.productId}/maps/${opts.mapId}/send-to-archie`
        : undefined,
      revision: revision?.revision,
      readOnly: Boolean(lock) || Boolean(revision && !viewingCurrent),
    },
  };
  if (revision) {
    links.revision = revisionLinks(
      opts.productId,
      opts.mapId,
      revision,
      history,
      currentRevision!,
      Boolean(lock),
      found.map.kind === 'initiative-map',
    );
    if (opts.send === 'none') links.revision!.canSend = false;
  }
  if (found.map.kind === 'epic-map' && revision) {
    const of = changesMap(opts.mapId, listProductMaps(opts.productId, opts.drafts), opts.locks?.list(opts.productId) ?? []);
    if (of && links.revision) links.revision.summary = [`${lock ? 'An approved' : 'A proposed'} change to ${of}, which the team approved before. The map ${of} stays as it was approved.`, ...links.revision.summary];
    const authority = holdsDecisionAuthority(opts.team ?? [], opts.actor, opts.authorityRoles ?? []);
    links.approval = {
      revision: revision.revision,
      current: currentRevision!,
      locked: Boolean(lock),
      viewingCurrent,
      actor: opts.actor,
      role: authority.role,
      canApprove: viewingCurrent && !lock,
      approveUrl: `/api/products/${opts.productId}/maps/${opts.mapId}/approve`,
      authorityRoles: (opts.authorityRoles ?? []).slice(),
      approvedBy: lock?.approvedBy,
      throughAi: lock?.throughAi,
      approvedRole: lock?.role,
      lockedRevision: lock?.revision,
      flowProgress: lock?.flow.progress,
      flowResult: lock?.flow.result,
      flowState: lock?.flow.state,
    };
  }
  const map = revision ? revisionMap({ ...revision, data }) : found.map;
  if (map.kind === 'initiative-map') {
    const epicHrefs: Record<string, string> = {};
    const raw = data as { epics?: Array<{ id?: string; epic_map?: string; number?: number }> };
    const known = opts.drafts?.current(opts.productId)?.links;
    for (const epic of raw.epics ?? []) {
      if (!epic.id) continue;
      if (known) {
        if (Object.hasOwn(known, epic.id) && known[epic.id]) epicHrefs[epic.id] = `/ui/products/${opts.productId}/maps/${known[epic.id]}`;
        continue;
      }
      let child = String(epic.epic_map ?? '').replace(/\.json$/i, '') || (epic.number ? `epic-${epic.number}` : '');
      if (!child) continue;
      if (!resolveProductMap({ productId: opts.productId, mapId: child, drafts: opts.drafts })) {
        // Archie's epic_map may name a file other than the stored epic map id. Find the stored epic map
        // Archie returned with this initiative map, without changing the stored map.
        const linked = linkedEpicMapId(opts.drafts?.current(opts.productId) ?? null, epic, (raw.epics ?? []).indexOf(epic));
        if (!linked) continue;
        child = linked;
      }
      epicHrefs[epic.id] = `/ui/products/${opts.productId}/maps/${child}`;
    }
    links.epicHrefs = epicHrefs;
  } else {
    const parent = parentProductInitiative({ productId: opts.productId, mapId: opts.mapId, drafts: opts.drafts });
    if (parent) {
      links.initiativeHref = `/ui/products/${opts.productId}/maps/${parent.mapId}`;
      links.initiativeTitle = parent.map.title;
    }
  }
  const shown = lock && revision?.revision === lock.revision ? withProgress(data, opts.progress) : data;
  const page = await mapPage(data, links, mapDrawer, shown);
  return opts.send === 'retry' ? page.replace('id="send-archie">Send comments to Archie<', 'id="send-archie">Try again<') : page;
}

export function catalogMapOrNull(mapId: string): CatalogMap | null {
  return getCatalogMap(mapId);
}

export function portalMapForComments(opts: {
  productId: string;
  mapId: string;
  revision?: number;
  revisions: MapRevisionStore;
  drafts?: DraftStore;
}): CatalogMap | null {
  const found = resolveProductMap({ productId: opts.productId, mapId: opts.mapId, drafts: opts.drafts });
  if (!found) return null;
  if (found.map.kind !== 'epic-map') return found;
  const revision = opts.revision == null
    ? opts.revisions.current(opts.productId, opts.mapId, found.data)
    : opts.revisions.get(opts.productId, opts.mapId, opts.revision, found.data);
  return { ...found, data: revision.data, map: revisionMap(revision) };
}
