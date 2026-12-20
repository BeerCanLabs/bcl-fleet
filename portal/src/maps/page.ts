// Portal pages that host the interactive maps and the team comment loop.

import { renderMapHtml, type PageLinks } from '../../../packages/map-design-system/src/render.ts';
import { escapeHtml } from '../ui/html.ts';
import type { DraftStore } from '../intake/drafts.ts';
import { holdsDecisionAuthority } from '../approval/authority.ts';
import type { TeamMember } from '../registry/product.ts';
import { getCatalogMap, type CatalogMap } from './catalog.ts';
import { listProductMaps, parentProductInitiative, resolveProductMap } from './resolve.ts';
import { MapLockStore, type MapLock } from './lock.ts';
import { MapRevisionStore, RevisionError, revisionMap, type MapRevision } from './revisions.ts';

export function mapsIndexPage(opts: {
  productId: string;
  productName: string;
  actor: string;
  drafts?: DraftStore;
  locks?: MapLockStore;
}): string {
  const maps = listProductMaps(opts.productId, opts.drafts);
  const items = maps.map((m) => {
    const kind = m.map.kind === 'initiative-map' ? 'Initiative map' : 'Epic map';
    const lock = m.map.kind === 'epic-map' ? opts.locks?.get(opts.productId, m.mapId) : null;
    const status = lock ? ` · locked at revision ${lock.revision}` : '';
    return `<li><a href="/ui/products/${escapeHtml(opts.productId)}/maps/${escapeHtml(m.mapId)}">${escapeHtml(m.map.title)}</a> · ${kind}${status}</li>`;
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
  <p><a href="/ui/products/${escapeHtml(opts.productId)}">Back to the product</a> · <a href="/ui/setup">Set up a product</a></p>
  <h1>Maps for ${escapeHtml(opts.productName)}</h1>
  <p>Signed in as ${escapeHtml(opts.actor)}. Open a map to review it. Any team member can comment on epics, slices, demos, and dependencies. Send those comments to Archie to publish a revised epic map. Only a team member whose role holds decision authority can approve the revision the team agreed on. Approval locks that stored revision. Then a team member whose role holds decision authority tells Flow to go. Review stays in this portal.</p>
  <ul>${items}</ul>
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
    canSend: viewing.revision === current && !locked,
  };
}

function lockedData(data: unknown, lock: MapLock | null): unknown {
  if (!lock || !data || typeof data !== 'object' || Array.isArray(data)) return data;
  const next = structuredClone(data) as { approval?: { required?: boolean; state?: string } };
  next.approval = { required: true, state: 'approved' };
  return next;
}

export function renderPortalMap(opts: {
  productId: string;
  mapId: string;
  actor: string;
  revision?: number;
  revisions?: MapRevisionStore;
  drafts?: DraftStore;
  locks?: MapLockStore;
  team?: TeamMember[];
  authorityRoles?: string[];
}): string | null {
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
    );
  }
  if (found.map.kind === 'epic-map' && revision) {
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
    for (const epic of raw.epics ?? []) {
      if (!epic.id) continue;
      const child = String(epic.epic_map ?? '').replace(/\.json$/i, '') || (epic.number ? `epic-${epic.number}` : '');
      if (!child) continue;
      if (resolveProductMap({ productId: opts.productId, mapId: child, drafts: opts.drafts })) {
        epicHrefs[epic.id] = `/ui/products/${opts.productId}/maps/${child}`;
      }
    }
    links.epicHrefs = epicHrefs;
  } else {
    const parent = parentProductInitiative({ productId: opts.productId, mapId: opts.mapId, drafts: opts.drafts });
    if (parent) {
      links.initiativeHref = `/ui/products/${opts.productId}/maps/${parent.mapId}`;
      links.initiativeTitle = parent.map.title;
    }
  }
  return renderMapHtml(data, undefined, links);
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
