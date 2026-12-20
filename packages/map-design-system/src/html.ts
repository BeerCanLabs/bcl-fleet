import type { MapLayout } from './layout.ts';
import { CARD_PAD, LABEL_LH, PHASE_SUM_LH, TITLE_LH } from './layout.ts';
import type { MapCard, NormalizedMap } from './model.ts';
import type { MapTheme } from './theme.ts';
import { canonicalTheme } from './theme.ts';
import { FONT, esc } from './wrap.ts';

function linesHtml(lines: string[], cls: string): string {
  return lines.map((l) => `<span class="${cls}">${esc(l)}</span>`).join('');
}

function cardHtml(c: MapLayout['cards'][number], theme: MapTheme): string {
  const radius = theme.shapes.boxRadius;
  const border = theme.shapes.borderWidth;
  const dash = c.merge ? 'border-style:dashed;' : '';
  const badge = c.card.execution
    ? `<span class="badge badge-${c.card.execution.toLowerCase()}">${esc(c.card.execution)}</span>`
    : '';
  const status = c.card.status ? `<span class="status">${esc(c.card.status)}</span>` : '';
  const mergeTag = c.merge ? '<span class="merge-tag">Merge point</span>' : '';
  return (
    `<button type="button" class="card${c.merge ? ' card-merge' : ''}" data-card="${esc(c.card.id)}" ` +
    `style="left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;border-radius:${radius}px;` +
    `border-width:${border}px;border-color:${c.laneColor};background:${theme.colors.boxFill};${dash}">` +
    `<span class="kicker">${esc(c.kicker)}</span>${mergeTag}` +
    `<span class="title">${linesHtml(c.title, 'title-line')}</span>` +
    status + badge +
    `</button>`
  );
}

function detailArticle(map: NormalizedMap, card: MapCard): string {
  const incoming = map.edges.filter((e) => e.to === card.id);
  const outgoing = map.edges.filter((e) => e.from === card.id);
  const lane = map.lanes.find((l) => l.id === card.lane_id);
  const bits: string[] = [];
  bits.push(`<article class="detail" id="detail-${esc(card.id)}" hidden>`);
  bits.push(`<h2>${esc(card.kind === 'demo' ? `Demo ${card.index}. ${card.title}` : card.title)}</h2>`);
  if (lane) {
    const laneWord = lane.kind === 'merge' ? 'Merge point' : map.kind === 'epic-map' ? 'Slice' : '';
    bits.push(`<p class="meta">${laneWord ? `${esc(laneWord)}: ` : ''}${esc(lane.name)} · Phase ${card.phase}</p>`);
  }
  if (card.value_statement) bits.push(`<p><strong>Value.</strong> ${esc(card.value_statement)}</p>`);
  if (card.demo_line) bits.push(`<p><strong>Demo.</strong> ${esc(card.demo_line)}</p>`);
  if (card.observable) bits.push(`<p><strong>Observable.</strong> ${esc(card.observable)}</p>`);
  if (card.summary) bits.push(`<p>${esc(card.summary)}</p>`);
  if (card.status) bits.push(`<p><strong>Status.</strong> ${esc(card.status)}</p>`);
  if (card.epic_map) bits.push(`<p><strong>Epic map.</strong> ${esc(card.epic_map)}</p>`);
  if (card.stories?.length) bits.push(`<p><strong>Stories.</strong> ${esc(card.stories.join(', '))}</p>`);
  if (card.actions?.length) {
    bits.push('<h3>Actions</h3><ul>');
    for (const a of card.actions) {
      const tag = a.execution ? ` (${esc(a.execution)})` : '';
      bits.push(`<li>${esc(a.summary)}${tag}</li>`);
    }
    bits.push('</ul>');
  }
  bits.push('<h3>Depends on</h3><ul>');
  if (!incoming.length) bits.push('<li>Nothing before this.</li>');
  for (const e of incoming) bits.push(`<li>${esc(e.from)} · ${esc(e.label)}: ${esc(e.intent)}</li>`);
  bits.push('</ul><h3>Unlocks</h3><ul>');
  if (!outgoing.length) bits.push('<li>Nothing after this.</li>');
  for (const e of outgoing) bits.push(`<li>${esc(e.to)} · ${esc(e.label)}: ${esc(e.intent)}</li>`);
  bits.push('</ul></article>');
  return bits.join('');
}

function css(theme: MapTheme): string {
  const c = theme.colors;
  return `
:root { color-scheme: light; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: ${c.background}; color: ${c.text}; font-family: ${FONT}; }
.page { display: grid; grid-template-columns: minmax(0, 1fr) 320px; min-height: 100vh; }
.main { padding: 20px 20px 40px; overflow: auto; }
.panel { border-left: 1px solid #d6d3d1; background: #fff; padding: 20px; overflow: auto; }
.panel h2 { margin: 0 0 8px; font-size: 18px; line-height: 1.3; overflow-wrap: anywhere; }
.panel h3 { margin: 16px 0 6px; font-size: 13px; }
.panel p, .panel li { font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
.panel .hint { color: #57534e; }
.kicker-page { font-size: 12px; letter-spacing: 0.04em; text-transform: uppercase; color: #57534e; margin: 0 0 4px; }
h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.25; overflow-wrap: anywhere; }
.subtitle { margin: 0 0 12px; max-width: 72ch; line-height: 1.45; }
.banner { margin: 0 0 12px; font-weight: 700; }
.legend { display: flex; gap: 16px; margin: 0 0 12px; font-size: 12px; }
.legend span { display: inline-flex; align-items: center; gap: 6px; }
.swatch { width: 12px; height: 12px; border-radius: 3px; display: inline-block; }
.map { position: relative; }
.phase { position: absolute; }
.phase-title { display: block; font-size: 14px; font-weight: ${theme.shapes.phaseHeaderWeight}; color: ${c.phaseHeaderInk}; }
.phase-sum, .label-line, .title-line { display: block; overflow-wrap: anywhere; }
.phase-sum { font-size: 11px; line-height: ${PHASE_SUM_LH}px; color: #57534e; }
.label { position: absolute; font-size: 13px; font-weight: 700; line-height: ${LABEL_LH}px; }
.card { position: absolute; text-align: left; padding: ${CARD_PAD}px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; font: inherit; color: inherit; }
.card:hover, .card:focus { outline: 2px solid ${c.arrow}; outline-offset: 2px; }
.card .kicker { font-size: 11px; color: #57534e; }
.card .title { font-size: 14px; font-weight: 700; line-height: ${TITLE_LH}px; }
.card .status { font-size: 11px; }
.badge { align-self: flex-start; font-size: 10px; font-weight: 700; border-radius: 999px; padding: 2px 8px; }
.badge-interactive { background: ${c.badges.INTERACTIVE.fill}; color: ${c.badges.INTERACTIVE.ink}; }
.badge-deterministic { background: ${c.badges.DETERMINISTIC.fill}; color: ${c.badges.DETERMINISTIC.ink}; }
.merge-tag { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: ${c.lanes.merge}; }
.arrows { position: absolute; inset: 0; pointer-events: none; }
.arrows path { fill: none; stroke: ${c.arrow}; stroke-width: 1.6; }
.arrows path.is-hot { stroke-width: 2.6; }
@media (max-width: 960px) { .page { grid-template-columns: 1fr; } .panel { border-left: 0; border-top: 1px solid #d6d3d1; } }
`.trim();
}

const SCRIPT = `
(function () {
  var panel = document.getElementById('detail-panel');
  var hint = document.getElementById('detail-hint');
  function show(id) {
    var articles = panel.querySelectorAll('.detail');
    for (var i = 0; i < articles.length; i++) articles[i].hidden = true;
    var article = document.getElementById('detail-' + id);
    if (article) { article.hidden = false; if (hint) hint.hidden = true; }
    var paths = document.querySelectorAll('.arrows path');
    for (var j = 0; j < paths.length; j++) {
      var p = paths[j];
      var hot = p.getAttribute('data-from') === id || p.getAttribute('data-to') === id;
      if (hot) p.classList.add('is-hot'); else p.classList.remove('is-hot');
    }
    var cards = document.querySelectorAll('.card');
    for (var k = 0; k < cards.length; k++) {
      if (cards[k].getAttribute('data-card') === id) cards[k].setAttribute('aria-pressed', 'true');
      else cards[k].setAttribute('aria-pressed', 'false');
    }
  }
  document.querySelectorAll('.card').forEach(function (node) {
    node.addEventListener('click', function () { show(node.getAttribute('data-card')); });
  });
})();
`.trim();

export function renderHtml(map: NormalizedMap, layout: MapLayout, theme: MapTheme): string {
  const arrows = layout.edges.map((e) =>
    `<path data-edge="${esc(e.from)}-${esc(e.to)}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${e.d}" marker-end="url(#arrowhead)"/>`,
  ).join('');
  const labels = layout.labels.map((l) =>
    `<div class="label" data-lane="${esc(l.lane_id)}" style="left:${l.x}px;top:${l.y}px;width:${l.w}px;color:${l.color}">${linesHtml(l.lines, 'label-line')}</div>`,
  ).join('');
  const phases = layout.phases.map((p) =>
    `<div class="phase" data-phase="${p.phase}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px">` +
    `<span class="phase-title">${esc(p.title)}</span>${linesHtml(p.summary, 'phase-sum')}</div>`,
  ).join('');
  const cards = layout.cards.map((c) => cardHtml(c, theme)).join('');
  const details = [...map.cards].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id)).map((c) => detailArticle(map, c)).join('');
  const legend = map.kind === 'epic-map'
    ? `<div class="legend"><span><i class="swatch" style="background:${theme.colors.badges.INTERACTIVE.fill}"></i>Interactive</span>` +
      `<span><i class="swatch" style="background:${theme.colors.badges.DETERMINISTIC.fill}"></i>Deterministic</span>` +
      `<span><i class="swatch" style="background:${theme.colors.lanes.merge}"></i>Merge point</span></div>`
    : '';
  const embed = (value: string) => value.replace(/</g, '\\u003c');
  const source = embed(JSON.stringify(map.source, null, 2));
  const themeJson = embed(canonicalTheme(theme));
  return (
    `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<title>${esc(map.title)}</title>\n<style>\n${css(theme)}\n</style>\n</head>\n<body>\n` +
    `<div class="page">\n<main class="main">\n` +
    `<p class="kicker-page">${esc(map.kicker)}</p>\n<h1>${esc(map.title)}</h1>\n` +
    (map.subtitle ? `<p class="subtitle">${esc(map.subtitle)}</p>\n` : '') +
    (map.banner ? `<p class="banner">${esc(map.banner)}</p>\n` : '') +
    legend +
    `<div class="map" style="width:${layout.width}px;height:${layout.height}px">\n` +
    `<svg class="arrows" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true">` +
    `<defs><marker id="arrowhead" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">` +
    `<path d="M0 0 L8 4 L0 8 Z" fill="${theme.colors.arrow}"/></marker></defs>${arrows}</svg>\n` +
    labels + phases + cards +
    `\n</div>\n</main>\n<aside class="panel" id="detail-panel" aria-live="polite">\n` +
    `<p class="hint" id="detail-hint">Select ${map.kind === 'epic-map' ? 'a demo' : 'an epic'} to open the detail panel.</p>\n` +
    details +
    `\n</aside>\n</div>\n` +
    `<script type="application/json" id="source-map">${source}</script>\n` +
    `<script type="application/json" id="source-theme">${themeJson}</script>\n` +
    `<script>\n${SCRIPT}\n</script>\n</body>\n</html>\n`
  );
}
