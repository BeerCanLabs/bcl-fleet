// The owner's "Tell Flo to go" panel on a locked epic map (docs/flow-handoff.md, #105).
// Added by the portal after the map page is rendered, so the shared map renderer stays unchanged.

import { mayStartAgain } from '../fleet/run-watch.ts';
import { escapeHtml } from '../ui/html.ts';
import type { MapLock } from './lock.ts';

export function goPanel(opts: {
  productId: string;
  mapId: string;
  lock: MapLock;
  canGo: boolean;
  factoryRunner: boolean;
}): string {
  const flow = opts.lock.flow;
  const action = `/api/products/${encodeURIComponent(opts.productId)}/maps/${encodeURIComponent(opts.mapId)}/go`;
  const started = !mayStartAgain(flow);
  const waiting = !flow.runId && flow.state !== 'failed' && flow.state !== 'unknown';
  const lines: string[] = [];
  if (waiting) {
    lines.push(`<p id="flow-go-status">The map is approved and locked. Tell Flo to go to start Flo.</p>`);
  } else {
    lines.push(`<p id="flow-go-status">${escapeHtml(flow.progress)}${flow.runId ? ` Run id: <code>${escapeHtml(flow.runId)}</code>.` : ''}</p>`);
    if (flow.result) lines.push(`<p>${escapeHtml(flow.result)}</p>`);
    if (flow.failure) lines.push(`<p class="flow-go-failure" style="color:#b91c1c">${escapeHtml(flow.failure)}</p>`);
  }
  if (!started && opts.canGo) {
    const label = flow.runId || flow.state === 'failed' || flow.state === 'unknown' ? 'Tell Flo to go again' : 'Tell Flo to go';
    lines.push(`<form method="post" action="${action}"><button type="submit" id="flow-go">${label}</button></form>`);
  } else if (!started) {
    lines.push(`<p class="hint">A team member whose role holds decision authority tells Flo to go.</p>`);
  }
  const where = opts.factoryRunner
    ? 'Flo runs in the factory.'
    : 'No factory is configured: Flo is a local stand-in for development.';
  return `<section id="flow-go-panel" style="max-width:880px;margin:1rem auto;padding:12px 16px;border:1px solid #d6d3d1;border-radius:8px;font:15px/1.45 system-ui,sans-serif">` +
    `<h2 style="margin:0 0 8px;font-size:16px">Flo</h2>${lines.join('')}<p style="color:#57534e;font-size:13px">${where}</p></section>`;
}

/** Put the panel at the top of the page body. */
export function withGoPanel(page: string, panel: string): string {
  const m = page.match(/<body[^>]*>/i);
  if (!m || m.index === undefined) return panel + page;
  const at = m.index + m[0].length;
  return page.slice(0, at) + panel + page.slice(at);
}
