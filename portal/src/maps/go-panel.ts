// The owner's "Tell Flo to go" panel on a locked epic map (docs/flow-handoff.md, #105).
// Added by the portal after the map page is rendered, so the shared map renderer stays unchanged.

import { endedWithoutWork, mayStartAgain } from '../fleet/run-watch.ts';
import { escapeHtml } from '../ui/html.ts';
import type { MapLock } from './lock.ts';

/** How the portal's panels on a map page look; the colors come from the map where it has them. */
export const PANEL_STYLE = 'max-width:1440px;margin:0 auto 14px;padding:12px 20px;border:1px solid var(--border,#d6d3d1);border-radius:12px;background:var(--surface,#fff);font-size:14px;line-height:1.5';
/** Where the panels go on a page that says so; otherwise they go at the top of the page body. */
export const PANELS_HERE = '<!--portal-panels-->';

/** Says that the approval is done, and whose it was, to someone who looks for a button to approve with. */
function approvedLine(lock: MapLock): string {
  const at = new Date(lock.lockedAt);
  const when = Number.isNaN(at.getTime()) ? '' : ` on <time datetime="${at.toISOString()}">${at.toISOString().slice(0, 16).replace('T', ' ')} UTC</time>`;
  return `<p id="flow-go-approved"><strong>This map is approved.</strong>${lock.approvedBy ? ` ${escapeHtml(lock.approvedBy)} approved revision ${lock.revision}${when}.` : ''} Nobody has to approve it again.</p>`;
}

export function goPanel(opts: {
  productId: string;
  mapId: string;
  lock: MapLock;
  canGo: boolean;
  factoryRunner: boolean;
  /** A story of this map is being built or done. */
  workBegun: boolean;
}): string {
  const flow = opts.lock.flow;
  const action = `/api/products/${encodeURIComponent(opts.productId)}/maps/${encodeURIComponent(opts.mapId)}/go`;
  const idle = endedWithoutWork(flow, opts.workBegun);
  const started = !mayStartAgain(flow) && !idle;
  const waiting = !flow.runId && flow.state !== 'failed' && flow.state !== 'unknown';
  const lines = [approvedLine(opts.lock)];
  if (waiting) {
    lines.push(`<p id="flow-go-status">Flo has not been started for this map yet.</p>`);
  } else {
    lines.push(`<p id="flow-go-status">${escapeHtml(flow.progress)}${flow.runId ? ` Run id: <code>${escapeHtml(flow.runId)}</code>.` : ''}</p>`);
    if (flow.result) lines.push(`<p>${escapeHtml(flow.result)}</p>`);
    if (flow.failure) lines.push(`<p class="flow-go-failure" style="color:#b91c1c">${escapeHtml(flow.failure)}</p>`);
  }
  if (idle) lines.push('<p id="flow-go-idle">No story of this map is being built yet. The other agents may still be preparing them. When nothing has come after half an hour, press Tell Flo to go: she looks at what is there and takes the next step from it.</p>');
  if (!started && opts.canGo) {
    lines.push(`<form method="post" action="${action}"><button type="submit" id="flow-go">Tell Flo to go</button></form>`);
  } else if (!started) {
    lines.push(`<p class="hint">A team member whose role holds decision authority tells Flo to go.</p>`);
  }
  const where = opts.factoryRunner
    ? 'Flo runs in the factory.'
    : 'No factory is configured: Flo is a local stand-in for development.';
  return `<section id="flow-go-panel" class="map-panel" style="${PANEL_STYLE}">` +
    `<h2 style="margin:0 0 8px;font-size:16px">Flo</h2>${lines.join('')}<p style="color:#57534e;font-size:13px">${where}</p></section>`;
}

/** Put the panel on the page, above what is there. */
export function withGoPanel(page: string, panel: string): string {
  const here = page.indexOf(PANELS_HERE);
  if (here >= 0) return page.slice(0, here + PANELS_HERE.length) + panel + page.slice(here + PANELS_HERE.length);
  const m = page.match(/<body[^>]*>/i);
  if (!m || m.index === undefined) return panel + page;
  const at = m.index + m[0].length;
  return page.slice(0, at) + panel + page.slice(at);
}
