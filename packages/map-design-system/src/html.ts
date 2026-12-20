import type { MapLayout } from './layout.ts';
import { CARD_PAD, LABEL_LH, PHASE_SUM_LH, TITLE_LH } from './layout.ts';
import type { MapCard, NormalizedMap } from './model.ts';
import type { MapTheme } from './theme.ts';
import { canonicalTheme } from './theme.ts';
import { DESIGN_SYSTEM_VERSION } from './version.ts';
import { FONT, esc } from './wrap.ts';

export interface PageLinks {
  initiativeHref?: string;
  initiativeTitle?: string;
  epicHrefs?: Record<string, string>;
}

function linesHtml(lines: string[], cls: string): string {
  return lines.map((l) => `<span class="${cls}">${esc(l)}</span>`).join('');
}

function cardHtml(c: MapLayout['cards'][number], theme: MapTheme, href?: string): string {
  const radius = theme.shapes.boxRadius;
  const border = theme.shapes.borderWidth;
  const dash = c.merge ? 'border-style:dashed;' : '';
  const badge = c.card.execution
    ? `<span class="badge badge-${c.card.execution.toLowerCase()}">${esc(c.card.execution)}</span>`
    : '';
  const status = c.card.status ? `<span class="status">${esc(c.card.status)}</span>` : '';
  const mergeTag = c.merge ? '<span class="merge-tag">Merge point</span>' : '';
  const style =
    `left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;border-radius:${radius}px;` +
    `border-width:${border}px;border-color:${c.laneColor};background:${theme.colors.boxFill};${dash}`;
  const inner =
    `<span class="kicker">${esc(c.kicker)}</span>${mergeTag}` +
    `<span class="title">${linesHtml(c.title, 'title-line')}</span>` +
    status + badge;
  const common =
    `class="card${c.merge ? ' card-merge' : ''}" data-card="${esc(c.card.id)}" data-phase="${c.card.phase}" ` +
    `style="${style}"`;
  if (href) {
    return `<a ${common} href="${esc(href)}">${inner}</a>`;
  }
  return `<button type="button" ${common}>${inner}</button>`;
}

function detailArticle(map: NormalizedMap, card: MapCard, href?: string): string {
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
  if (href) bits.push(`<p><a class="epic-link" href="${esc(href)}">Open epic map</a></p>`);
  else if (card.epic_map) bits.push(`<p><strong>Epic map.</strong> ${esc(card.epic_map)}</p>`);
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

function crumbs(map: NormalizedMap, links: PageLinks): string {
  if (map.kind === 'epic-map' && links.initiativeHref) {
    return (
      `<nav class="crumbs" aria-label="Breadcrumb">` +
      `<a href="${esc(links.initiativeHref)}">${esc(links.initiativeTitle ?? 'Initiative')}</a>` +
      `<span aria-hidden="true">/</span>` +
      `<span>${esc(map.title)}</span></nav>`
    );
  }
  const label = map.kind === 'initiative-map' ? 'Initiative' : 'Epic';
  return `<nav class="crumbs" aria-label="Breadcrumb"><span>${esc(label)}: ${esc(map.title)}</span></nav>`;
}

function css(theme: MapTheme, kind: NormalizedMap['kind']): string {
  const c = theme.colors;
  const wide = kind === 'initiative-map' ? 'min-width: 1100px;' : '';
  return `
:root { color-scheme: light; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: ${c.background}; color: ${c.text}; font-family: ${FONT}; ${wide} }
.page { display: grid; grid-template-columns: minmax(760px, 1fr) 340px; min-height: 100vh; }
.main { padding: 20px 20px 40px; overflow: auto; }
.panel { position: sticky; top: 0; height: 100vh; border-left: 1px solid #d6d3d1; background: #fff; padding: 20px; overflow: auto; }
.panel h2 { margin: 0 0 8px; font-size: 18px; line-height: 1.3; overflow-wrap: anywhere; }
.panel h3 { margin: 16px 0 6px; font-size: 13px; }
.panel p, .panel li { font-size: 13px; line-height: 1.45; overflow-wrap: anywhere; }
.panel .hint { color: #57534e; }
.crumbs { display: flex; gap: 8px; align-items: center; margin: 0 0 12px; font-size: 13px; }
.crumbs a { color: ${c.arrow}; }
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
.card { position: absolute; text-align: left; padding: ${CARD_PAD}px; cursor: pointer; display: flex; flex-direction: column; gap: 4px; font: inherit; color: inherit; text-decoration: none; }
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
.epic-link { font-weight: 700; }
@media (max-width: 960px) {
  html, body { min-width: 0; }
  .page { grid-template-columns: 1fr; min-width: 0; }
  .panel { position: relative; height: auto; border-left: 0; border-top: 1px solid #d6d3d1; }
}
`.trim();
}

const SCRIPT = `
(function () {
  var panel = document.getElementById('detail-panel');
  var hint = document.getElementById('detail-hint');
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
  function cardId(node) { return node.getAttribute('data-card'); }
  function show(id, updateHash) {
    var articles = panel.querySelectorAll('.detail');
    for (var i = 0; i < articles.length; i++) articles[i].hidden = true;
    var article = id ? document.getElementById('detail-' + id) : null;
    if (article) { article.hidden = false; if (hint) hint.hidden = true; }
    else if (hint) hint.hidden = false;
    var paths = document.querySelectorAll('.arrows path');
    for (var j = 0; j < paths.length; j++) {
      var p = paths[j];
      var hot = id && (p.getAttribute('data-from') === id || p.getAttribute('data-to') === id);
      if (hot) p.classList.add('is-hot'); else p.classList.remove('is-hot');
    }
    for (var k = 0; k < cards.length; k++) {
      if (id && cardId(cards[k]) === id) cards[k].setAttribute('aria-pressed', 'true');
      else cards[k].setAttribute('aria-pressed', 'false');
    }
    if (updateHash) {
      if (!id) {
        if (history.replaceState) history.replaceState(null, '', location.pathname + location.search);
      } else if (history.replaceState) history.replaceState(null, '', '#' + id);
    }
  }
  function sorted() {
    return cards.slice().sort(function (a, b) {
      var pa = +a.getAttribute('data-phase'), pb = +b.getAttribute('data-phase');
      if (pa !== pb) return pa - pb;
      var ya = parseFloat(a.style.top), yb = parseFloat(b.style.top);
      if (ya !== yb) return ya - yb;
      return parseFloat(a.style.left) - parseFloat(b.style.left);
    });
  }
  function current() {
    var active = document.activeElement;
    if (active && active.classList && active.classList.contains('card')) return active;
    var pressed = document.querySelector('.card[aria-pressed="true"]');
    return pressed || sorted()[0];
  }
  function move(dx, dy) {
    var list = sorted();
    var cur = current();
    if (!cur) return;
    var phase = +cur.getAttribute('data-phase');
    var top = parseFloat(cur.style.top);
    var candidate = null;
    if (dx) {
      var phases = [];
      list.forEach(function (c) {
        var p = +c.getAttribute('data-phase');
        if (phases.indexOf(p) < 0) phases.push(p);
      });
      phases.sort(function (a, b) { return a - b; });
      var idx = phases.indexOf(phase) + dx;
      if (idx < 0 || idx >= phases.length) return;
      var inPhase = list.filter(function (c) { return +c.getAttribute('data-phase') === phases[idx]; });
      candidate = inPhase.reduce(function (best, c) {
        if (!best) return c;
        return Math.abs(parseFloat(c.style.top) - top) < Math.abs(parseFloat(best.style.top) - top) ? c : best;
      }, null);
    } else if (dy) {
      var same = list.filter(function (c) { return +c.getAttribute('data-phase') === phase; });
      same.sort(function (a, b) { return parseFloat(a.style.top) - parseFloat(b.style.top); });
      var i = same.indexOf(cur) + dy;
      if (i >= 0 && i < same.length) candidate = same[i];
    }
    if (candidate) candidate.focus({ preventScroll: true });
  }
  function activate(node) {
    var href = node.getAttribute('href');
    if (href) { location.href = href; return; }
    show(cardId(node), true);
  }
  cards.forEach(function (node) {
    node.addEventListener('click', function (ev) {
      if (node.tagName === 'A') return;
      ev.preventDefault();
      show(cardId(node), true);
    });
  });
  document.addEventListener('keydown', function (ev) {
    var tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (ev.key === 'ArrowRight') { ev.preventDefault(); move(1, 0); }
    else if (ev.key === 'ArrowLeft') { ev.preventDefault(); move(-1, 0); }
    else if (ev.key === 'ArrowDown') { ev.preventDefault(); move(0, 1); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); move(0, -1); }
    else if (ev.key === 'Home') {
      ev.preventDefault();
      var first = sorted()[0];
      if (first) first.focus({ preventScroll: true });
    } else if (ev.key === 'End') {
      ev.preventDefault();
      var all = sorted();
      if (all.length) all[all.length - 1].focus({ preventScroll: true });
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      var node = document.activeElement;
      if (node && node.classList && node.classList.contains('card')) {
        if (node.tagName === 'A' && ev.key === 'Enter') return;
        ev.preventDefault();
        activate(node);
      }
    } else if (ev.key === 'Escape') {
      show('', true);
    }
  });
  function fromHash() {
    var id = (location.hash || '').replace(/^#/, '');
    if (!id) return;
    var node = document.querySelector('.card[data-card="' + id + '"]');
    if (!node || node.tagName === 'A') return;
    show(id, false);
    node.focus({ preventScroll: true });
  }
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
`.trim();

export function renderHtml(map: NormalizedMap, layout: MapLayout, theme: MapTheme, links: PageLinks = {}): string {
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
  const cards = layout.cards.map((c) => cardHtml(c, theme, links.epicHrefs?.[c.card.id])).join('');
  const details = [...map.cards].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id))
    .map((c) => detailArticle(map, c, links.epicHrefs?.[c.id])).join('');
  const legend = map.kind === 'epic-map'
    ? `<div class="legend"><span><i class="swatch" style="background:${theme.colors.badges.INTERACTIVE.fill}"></i>Interactive</span>` +
      `<span><i class="swatch" style="background:${theme.colors.badges.DETERMINISTIC.fill}"></i>Deterministic</span>` +
      `<span><i class="swatch" style="background:${theme.colors.lanes.merge}"></i>Merge point</span></div>`
    : `<div class="legend"><span><i class="swatch" style="background:${theme.colors.lanes.merge}"></i>Merge point</span></div>`;
  const embed = (value: string) => value.replace(/</g, '\\u003c');
  const source = embed(JSON.stringify(map.source, null, 2));
  const themeJson = embed(canonicalTheme(theme));
  const hint = map.kind === 'epic-map'
    ? 'Select a demo to read it in the sidebar.'
    : links.epicHrefs && Object.keys(links.epicHrefs).length
      ? 'Select an epic to open its epic map.'
      : 'Select an epic to read it in the sidebar.';
  const bodyClass = map.kind === 'initiative-map' ? 'initiative-map' : 'epic-map';
  return (
    `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">\n` +
    `<meta name="map-design-system" content="${DESIGN_SYSTEM_VERSION}">\n` +
    `<title>${esc(map.title)}</title>\n<style>\n${css(theme, map.kind)}\n</style>\n</head>\n` +
    `<body class="${bodyClass}" data-design-system="${DESIGN_SYSTEM_VERSION}">\n` +
    `<div class="page">\n<main class="main">\n` +
    crumbs(map, links) +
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
    `<p class="hint" id="detail-hint">${hint}</p>\n` +
    details +
    `\n</aside>\n</div>\n` +
    `<script type="application/json" id="source-map">${source}</script>\n` +
    `<script type="application/json" id="source-theme">${themeJson}</script>\n` +
    `<script>\n${SCRIPT}\n</script>\n</body>\n</html>\n`
  );
}
