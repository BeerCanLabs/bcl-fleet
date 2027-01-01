// Readable PRD view for the Archie session. The stored PRD stays the original text.

import { escapeHtml } from './html.ts';
import { parsePrd, type Prd } from '../grooming/prd.ts';

function list(items: string[]): string {
  if (!items.length) return '<p>None listed.</p>';
  return `<ul>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

export function formatPrdHtml(prd: Prd): string {
  const outcomes = prd.outcomes.map((outcome) => {
    const titles = new Map(outcome.capabilities.map((cap) => [cap.id, cap.title]));
    const caps = outcome.capabilities.map((cap) => {
      const deps = cap.depends_on.length
        ? cap.depends_on.map((id) => titles.get(id) ?? id).join(', ')
        : 'nothing before this';
      return `<li class="cap">
        <strong>${escapeHtml(cap.title)}</strong>
        <p>${escapeHtml(cap.story)}</p>
        <p><strong>Demo.</strong> ${escapeHtml(cap.demo_line)}</p>
        <p><strong>Depends on.</strong> ${escapeHtml(deps)}</p>
      </li>`;
    }).join('');
    return `<section class="outcome">
      <h3>${escapeHtml(outcome.title)}</h3>
      <p>${escapeHtml(outcome.outcome)}</p>
      <p><strong>Success measure.</strong> ${escapeHtml(outcome.success_measure)}</p>
      ${outcome.why ? `<p><strong>Why.</strong> ${escapeHtml(outcome.why)}</p>` : ''}
      <h4>Capabilities</h4>
      <ul class="caps">${caps}</ul>
    </section>`;
  }).join('');
  return `<article class="prd">
    <h2>${escapeHtml(prd.title)}</h2>
    <p class="prd-meta">Product ${escapeHtml(prd.product)}${prd.repo ? ` · ${escapeHtml(prd.repo)}` : ''}</p>
    <h3>Outcomes</h3>
    ${outcomes}
    <h3>In scope</h3>
    ${list(prd.scope.in)}
    <h3>Out of scope</h3>
    ${list(prd.scope.out)}
  </article>`;
}

export function readablePrdHtml(text: string): string {
  try {
    return formatPrdHtml(parsePrd(text));
  } catch {
    const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    return `<article class="prd"><p class="as-written">${escapeHtml(body || text)}</p></article>`;
  }
}
