// Resolve catalog maps and maps Archie drafted from a submitted PRD.

import { normalizeMap } from '../../../packages/map-design-system/src/model.ts';
import type { DraftRevision, DraftStore } from '../intake/drafts.ts';
import { epicIdOf } from '../intake/archie-result.ts';
import type { CatalogMap } from './catalog.ts';
import type { MapLock } from './lock.ts';

export function draftMapId(epicNumber: number): string {
  return `epic-${epicNumber}`;
}

export function resolveProductMap(opts: {
  productId: string;
  mapId: string;
  drafts?: DraftStore;
}): CatalogMap | null {
  // Only maps made for this product: the fleet sample onboarding maps are not served under any product
  // (docs/guided-setup.md, "Open only a product's own maps by address, and link a product page to its maps list").
  const draft = opts.drafts?.current(opts.productId) ?? null;
  if (!draft) return null;
  return catalogFromDraft(opts.mapId, draft);
}

export function catalogFromDraft(mapId: string, draft: DraftRevision): CatalogMap | null {
  if (mapId === 'initiative' && draft.initiative) {
    return {
      mapId,
      file: 'initiative.json',
      data: draft.initiative,
      map: normalizeMap(draft.initiative),
    };
  }
  const match = /^epic-(\d+)$/.exec(mapId);
  if (!match) return null;
  const found = draft.maps.find((map) => map.epicNumber === Number(match[1]));
  if (!found) return null;
  return {
    mapId,
    file: found.file,
    data: found.json,
    map: normalizeMap(found.json),
  };
}

/**
 * The maps made for a product: the initiative map, when there is one, and the epic maps stored for the product
 * from a submitted PRD (docs/guided-setup.md, "List only a product's own maps"). The fleet sample onboarding maps
 * are not a product's maps, so they are not listed for any product.
 */
export function listProductMaps(productId: string, drafts?: DraftStore): CatalogMap[] {
  const maps: CatalogMap[] = [];
  const draft = drafts?.current(productId);
  if (!draft) return maps;
  if (draft.initiative) {
    const initiative = catalogFromDraft('initiative', draft);
    if (initiative && !maps.some((item) => item.mapId === 'initiative')) maps.push(initiative);
  }
  for (const item of draft.maps) {
    const mapId = draftMapId(item.epicNumber);
    if (maps.some((existing) => existing.mapId === mapId)) continue;
    const resolved = catalogFromDraft(mapId, draft);
    if (resolved) maps.push(resolved);
  }
  return maps;
}

/** The approved map a map would change, or did when it is approved too: the last one of the same epic the team approved before it. */
export function changesMap(mapId: string, maps: Array<{ mapId: string; data: unknown }>, locks: MapLock[]): string | null {
  const epic = epicIdOf(maps.find((m) => m.mapId === mapId)?.data);
  const own = locks.findIndex((l) => l.mapId === mapId);
  if (epic === null) return null;
  return (own < 0 ? locks : locks.slice(0, own)).findLast((l) => maps.some((m) => m.mapId === l.mapId && epicIdOf(m.data) === epic))?.mapId ?? null;
}

export function parentProductInitiative(opts: {
  productId: string;
  mapId: string;
  drafts?: DraftStore;
}): CatalogMap | null {
  const draft = opts.drafts?.current(opts.productId);
  if (!draft?.initiative) return null;
  const child = draft.maps.find((map) => draftMapId(map.epicNumber) === opts.mapId);
  if (!child || child.kept) return null;
  return catalogFromDraft('initiative', draft);
}
