// Portal pages that host the interactive maps and the team comment loop.

import { renderMapHtml, type PageLinks } from '../../../packages/map-design-system/src/render.ts';
import { escapeHtml } from '../ui/html.ts';
import { getCatalogMap, listCatalogMaps, parentInitiative, type CatalogMap } from './catalog.ts';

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
  <p>Signed in as ${escapeHtml(opts.actor)}. Open a map to review it. Any team member can comment on epics, slices, demos, and dependencies.</p>
  <ul>${items}</ul>
</body>
</html>
`;
}

export function renderPortalMap(opts: {
  productId: string;
  mapId: string;
  actor: string;
}): string | null {
  const found = getCatalogMap(opts.mapId);
  if (!found) return null;
  const links: PageLinks = {
    mapsHref: `/ui/products/${opts.productId}/maps`,
    comments: {
      productId: opts.productId,
      mapId: opts.mapId,
      actor: opts.actor,
      commentsUrl: `/api/products/${opts.productId}/maps/${opts.mapId}/comments`,
    },
  };
  if (found.map.kind === 'initiative-map') {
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
  return renderMapHtml(found.data, undefined, links);
}

export function catalogMapOrNull(mapId: string): CatalogMap | null {
  return getCatalogMap(mapId);
}
