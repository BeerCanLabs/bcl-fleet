// Portal pages that host the interactive maps and the team comment loop.

import { renderMapHtml, type PageLinks } from '../../../packages/map-design-system/src/render.ts';
import { escapeHtml } from '../ui/html.ts';
import { getCatalogMap, listCatalogMaps, parentInitiative, type CatalogMap } from './catalog.ts';
import { MapRevisionStore, revisionMap, type MapRevision } from './revisions.ts';

export function mapsIndexPage(opts: {
  productId: string;
  productName: string;
  actor: string;
}): string {
  const maps = listCatalogMaps();
  const items = maps.map((m) => {
    const kind = m.map.kind === 'initiative-map' ? 'Initiative map' : 'Epic map';
    return `<li><a href="/ui/products/${escapeHtml(opts.productId)}/maps/${escapeHtml(m.mapId)}">${escapeHtml(m.map.title)}</a> · ${kind}</li>`;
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
  <p><a href="/ui/setup">Set up a product</a></p>
  <h1>Maps for ${escapeHtml(opts.productName)}</h1>
  <p>Signed in as ${escapeHtml(opts.actor)}. Open a map to review it. Any team member can comment on epics, slices, demos, and dependencies. Send those comments to Archie to publish a revised epic map.</p>
  <ul>${items}</ul>
</body>
</html>
`;
}

function revisionHref(productId: string, mapId: string, revision: number, current: number): string {
  if (revision === current) return `/ui/products/${productId}/maps/${mapId}`;
  return `/ui/products/${productId}/maps/${mapId}/revisions/${revision}`;
}

function revisionLinks(productId: string, mapId: string, viewing: MapRevision, history: MapRevision[], current: number): PageLinks['revision'] {
  return {
    viewing: viewing.revision,
    current,
    summary: viewing.summary,
    history: history.map((item) => ({
      revision: item.revision,
      href: revisionHref(productId, mapId, item.revision, current),
      current: item.revision === current,
    })),
    canSend: viewing.revision === current,
  };
}

export function renderPortalMap(opts: {
  productId: string;
  mapId: string;
  actor: string;
  revision?: number;
  revisions?: MapRevisionStore;
}): string | null {
  const found = getCatalogMap(opts.mapId);
  if (!found) return null;
  const revisions = opts.revisions ?? new MapRevisionStore();
  let data = found.data;
  let revision: MapRevision | null = null;
  let history: MapRevision[] = [];
  if (found.map.kind === 'epic-map') {
    history = revisions.list(opts.productId, opts.mapId);
    const current = history[history.length - 1]!;
    revision = opts.revision == null ? current : revisions.get(opts.productId, opts.mapId, opts.revision);
    data = revision.data;
  }
  const links: PageLinks = {
    mapsHref: `/ui/products/${opts.productId}/maps`,
    comments: {
      productId: opts.productId,
      mapId: opts.mapId,
      actor: opts.actor,
      commentsUrl: revision
        ? `/api/products/${opts.productId}/maps/${opts.mapId}/comments?revision=${revision.revision}`
        : `/api/products/${opts.productId}/maps/${opts.mapId}/comments`,
      sendUrl: revision && revision.revision === history[history.length - 1]?.revision
        ? `/api/products/${opts.productId}/maps/${opts.mapId}/send-to-archie`
        : undefined,
      revision: revision?.revision,
      readOnly: Boolean(revision && revision.revision !== history[history.length - 1]?.revision),
    },
  };
  if (revision) {
    links.revision = revisionLinks(opts.productId, opts.mapId, revision, history, history[history.length - 1]!.revision);
  }
  const map = revision ? revisionMap(revision) : found.map;
  if (map.kind === 'initiative-map') {
    const epicHrefs: Record<string, string> = {};
    const raw = found.data as { epics?: Array<{ id?: string; epic_map?: string }> };
    for (const epic of raw.epics ?? []) {
      if (!epic.id || !epic.epic_map) continue;
      const child = epic.epic_map.replace(/\.json$/i, '');
      if (getCatalogMap(child)) epicHrefs[epic.id] = `/ui/products/${opts.productId}/maps/${child}`;
    }
    links.epicHrefs = epicHrefs;
  } else {
    const parent = parentInitiative(opts.mapId);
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
}): CatalogMap | null {
  const found = getCatalogMap(opts.mapId);
  if (!found) return null;
  if (found.map.kind !== 'epic-map') return found;
  const revision = opts.revision == null
    ? opts.revisions.current(opts.productId, opts.mapId)
    : opts.revisions.get(opts.productId, opts.mapId, opts.revision);
  return { ...found, data: revision.data, map: revisionMap(revision) };
}
