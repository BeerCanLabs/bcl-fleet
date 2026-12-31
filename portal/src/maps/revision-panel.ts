// The state of the latest "Send comments to Archie" request on an epic map (docs/archie-intent-map.md,
// section 6). Added by the portal after the map page is rendered, so the shared map renderer stays unchanged.

import { PANEL_STYLE } from './go-panel.ts';
import { escapeHtml } from '../ui/html.ts';
import { intentMapLine } from '../intake/archie-runs.ts';
import type { ArchieRevisionRecord } from '../intake/archie-revisions.ts';

export function revisionPanel(record: ArchieRevisionRecord, unconfirmed = false): string {
  const lines = [`<p id="archie-revision-status" data-archie-revision-state="${escapeHtml(record.state)}">${escapeHtml(record.progress)}</p>`];
  // The failure usually repeats the progress line; show it once, plus anything the failure adds.
  const failureText = record.failure && record.failure.startsWith(record.progress)
    ? record.failure.slice(record.progress.length).trim()
    : record.failure && !record.progress.includes(record.failure) ? record.failure : '';
  if (failureText)
    lines.push(`<p class="archie-revision-failure" style="color:#b91c1c">${escapeHtml(failureText)}</p>`);
  if (unconfirmed)
    lines.push('<p>Archie may already be working on this map, so nothing new goes to him for now. "Try again" sends the same comments, and never starts a second run.</p>');
  if (record.intentMap) lines.push(`<p class="archie-intent-map">${escapeHtml(intentMapLine(record.intentMap))}</p>`);
  if (record.state === 'queued' || record.state === 'running')
    lines.push('<p class="hint">Reload this page to see whether Archie has finished.</p>');
  return `<section id="archie-revision-panel" class="map-panel" style="${PANEL_STYLE}">` +
    `<h2 style="margin:0 0 8px;font-size:16px">Comments sent to Archie</h2>${lines.join('')}` +
    '<p style="color:#57534e;font-size:13px">Archie revises the map in the factory with the intent map skill.</p></section>';
}
