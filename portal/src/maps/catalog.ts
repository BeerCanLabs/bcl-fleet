// Onboarding initiative and epic maps served by the Product Portal.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeMap, type NormalizedMap } from '../../../packages/map-design-system/src/model.ts';
import { validateMap } from '../../../packages/map-design-system/src/validate.ts';

export const MAPS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../packages/map-design-system/examples/onboarding-maps');

export interface CatalogMap {
  mapId: string;
  file: string;
  data: unknown;
  map: NormalizedMap;
}

function mapIdFromFile(file: string): string {
  return file.replace(/\.json$/i, '');
}

export function listCatalogMaps(dir = MAPS_DIR): CatalogMap[] {
  const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const maps: CatalogMap[] = [];
  for (const file of files) {
    const data = JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown;
    const check = validateMap(data);
    if (!check.ok) continue;
    maps.push({ mapId: mapIdFromFile(file), file, data, map: normalizeMap(data) });
  }
  return maps;
}

export function getCatalogMap(mapId: string, dir = MAPS_DIR): CatalogMap | null {
  return listCatalogMaps(dir).find((m) => m.mapId === mapId) ?? null;
}

export function parentInitiative(mapId: string, dir = MAPS_DIR): CatalogMap | null {
  const maps = listCatalogMaps(dir);
  const epic = maps.find((m) => m.mapId === mapId);
  if (!epic || epic.map.kind !== 'epic-map') return null;
  for (const candidate of maps) {
    if (candidate.map.kind !== 'initiative-map') continue;
    const raw = candidate.data as { epics?: Array<{ epic_map?: string }> };
    if ((raw.epics ?? []).some((e) => String(e.epic_map ?? '').replace(/\.json$/i, '') === mapId)) return candidate;
  }
  return null;
}

export function targetExists(map: NormalizedMap, kind: string, id: string): boolean {
  if (kind === 'epic') {
    if (map.kind === 'initiative-map') return map.cards.some((c) => c.id === id);
    const source = map.source as { epic?: { id?: string } };
    return id === (source.epic?.id ?? map.title) || map.cards.some((c) => c.id === id);
  }
  if (kind === 'slice') return map.lanes.some((l) => l.id === id);
  if (kind === 'demo') return map.cards.some((c) => c.id === id && c.kind === 'demo');
  if (kind === 'dependency') {
    const [from, to] = id.split('->');
    return !!from && !!to && map.edges.some((e) => e.from === from && e.to === to);
  }
  return false;
}
