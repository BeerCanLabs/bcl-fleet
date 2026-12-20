import { renderHtml, type PageLinks } from './html.ts';
import { layoutMap, type MapLayout } from './layout.ts';
import { normalizeMap, type NormalizedMap } from './model.ts';
import { resolveTheme, type MapTheme } from './theme.ts';

export type { PageLinks };

export interface RenderResult {
  html: string;
  layout: MapLayout;
  map: NormalizedMap;
  theme: MapTheme;
}

/** Render initiative-map or epic-map JSON to a self-contained HTML page. Same JSON + theme => same bytes. */
export function renderMap(data: unknown, theme?: unknown, links?: PageLinks): RenderResult {
  const map = normalizeMap(typeof data === 'string' ? JSON.parse(data) as unknown : data);
  const resolved = resolveTheme(theme);
  const layout = layoutMap(map, resolved.colors.lanes);
  const html = renderHtml(map, layout, resolved, links);
  return { html, layout, map, theme: resolved };
}

export function renderMapHtml(data: unknown, theme?: unknown, links?: PageLinks): string {
  return renderMap(data, theme, links).html;
}
