import type { MapLayout } from './layout.ts';
import { CARD_PAD, LABEL_LH, PHASE_SUM_LH, TITLE_LH } from './layout.ts';
import type { MapCard, NormalizedMap } from './model.ts';
import type { MapTheme } from './theme.ts';
import { canonicalTheme } from './theme.ts';
import { DESIGN_SYSTEM_VERSION } from './version.ts';
import { FONT, esc } from './wrap.ts';

export interface PageComments {
  productId: string;
  mapId: string;
  actor: string;
  commentsUrl: string;
  sendUrl?: string;
  revision?: number;
  readOnly?: boolean;
}

export interface PageRevision {
  viewing: number;
  current: number;
  summary: string[];
  history: Array<{ revision: number; href: string; current: boolean }>;
  canSend: boolean;
}

export interface PageApproval {
  revision: number;
  current: number;
  locked: boolean;
  viewingCurrent: boolean;
  actor: string;
  role: string | null;
  canApprove: boolean;
  approveUrl: string;
  authorityRoles: string[];
  approvedBy?: string;
  approvedRole?: string;
  /** The person's own AI that sent the approval, by the name it gave itself. */
  throughAi?: string;
  lockedRevision?: number;
  flowProgress?: string;
  flowResult?: string;
  flowState?: string;
}

export interface PageLinks {
  initiativeHref?: string;
  initiativeTitle?: string;
  epicHrefs?: Record<string, string>;
  comments?: PageComments;
  mapsHref?: string;
  revision?: PageRevision;
  approval?: PageApproval;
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
  const kind = c.card.kind === 'demo' ? 'demo' : 'epic';
  const common =
    `class="card${c.merge ? ' card-merge' : ''}" data-card="${esc(c.card.id)}" data-kind="${kind}" data-phase="${c.card.phase}" ` +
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
  bits.push('</ul>');
  bits.push(`<div class="thread" data-thread-kind="${card.kind === 'demo' ? 'demo' : 'epic'}" data-thread-id="${esc(card.id)}"></div>`);
  bits.push('</article>');
  return bits.join('');
}

function sliceArticle(map: NormalizedMap, lane: NormalizedMap['lanes'][number]): string {
  const cards = map.cards.filter((c) => c.lane_id === lane.id);
  const word = lane.kind === 'merge' ? 'Merge point' : map.kind === 'epic-map' ? 'Slice' : 'Lane';
  const bits: string[] = [];
  bits.push(`<article class="detail" id="detail-slice-${esc(lane.id)}" hidden>`);
  bits.push(`<h2>${esc(word)}: ${esc(lane.name)}</h2>`);
  bits.push(`<p class="meta">${esc(word)} on this map</p>`);
  if (lane.span_label) bits.push(`<p>${esc(lane.span_label)}</p>`);
  bits.push('<h3>On this lane</h3><ul>');
  if (!cards.length) bits.push('<li>Nothing on this lane yet.</li>');
  for (const c of cards) bits.push(`<li>${esc(c.kind === 'demo' ? `Demo ${c.index}. ${c.title}` : c.title)}</li>`);
  bits.push('</ul>');
  bits.push(`<div class="thread" data-thread-kind="slice" data-thread-id="${esc(lane.id)}"></div>`);
  bits.push('</article>');
  return bits.join('');
}

function dependencyArticle(map: NormalizedMap, edge: NormalizedMap['edges'][number]): string {
  const from = map.cards.find((c) => c.id === edge.from);
  const to = map.cards.find((c) => c.id === edge.to);
  const id = `${edge.from}->${edge.to}`;
  return (
    `<article class="detail" id="detail-dep-${esc(edge.from)}-${esc(edge.to)}" hidden>` +
    `<h2>Dependency</h2>` +
    `<p class="meta">${esc(from?.title ?? edge.from)} → ${esc(to?.title ?? edge.to)}</p>` +
    `<p><strong>Label.</strong> ${esc(edge.label)}</p>` +
    `<p><strong>Intent.</strong> ${esc(edge.intent)}</p>` +
    `<div class="thread" data-thread-kind="dependency" data-thread-id="${esc(id)}"></div>` +
    `</article>`
  );
}

function epicArticle(map: NormalizedMap): string {
  const source = map.source as { epic?: { id?: string; title?: string; outcome?: string } };
  const id = source.epic?.id ?? map.title;
  return (
    `<article class="detail" id="detail-epic-root" hidden>` +
    `<h2>${esc(map.title)}</h2>` +
    `<p class="meta">Epic</p>` +
    (map.subtitle ? `<p>${esc(map.subtitle)}</p>` : '') +
    `<div class="thread" data-thread-kind="epic" data-thread-id="${esc(id)}"></div>` +
    `</article>`
  );
}

function crumbs(map: NormalizedMap, links: PageLinks): string {
  const maps = links.mapsHref
    ? `<a href="${esc(links.mapsHref)}">Maps</a><span aria-hidden="true">/</span>`
    : '';
  if (map.kind === 'epic-map' && links.initiativeHref) {
    return (
      `<nav class="crumbs" aria-label="Breadcrumb">` +
      maps +
      `<a href="${esc(links.initiativeHref)}">${esc(links.initiativeTitle ?? 'Initiative')}</a>` +
      `<span aria-hidden="true">/</span>` +
      `<span>${esc(map.title)}</span></nav>`
    );
  }
  const label = map.kind === 'initiative-map' ? 'Initiative' : 'Epic';
  return `<nav class="crumbs" aria-label="Breadcrumb">${maps}<span>${esc(label)}: ${esc(map.title)}</span></nav>`;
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
.thread { margin-top: 16px; }
.thread h3 { margin-top: 0; }
.comment { border: 1px solid #e7e5e4; border-radius: 8px; padding: 8px 10px; margin: 0 0 8px; background: #fafaf9; }
.comment .who { font-size: 12px; font-weight: 700; }
.comment .when { font-size: 11px; color: #57534e; }
.comment p { margin: 4px 0 0; }
.comment-form { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; }
.comment-form textarea { width: 100%; min-height: 72px; font: inherit; padding: 8px; }
.comment-form button, .epic-comment { font: inherit; cursor: pointer; }
.comment-error { color: #b91c1c; font-size: 12px; }
.anchor { position: absolute; z-index: 3; min-width: 18px; height: 18px; border-radius: 999px; background: #0f766e; color: #fff; font-size: 11px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; padding: 0 5px; pointer-events: none; }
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
.label { position: absolute; font-size: 13px; font-weight: 700; line-height: ${LABEL_LH}px; background: transparent; border: 0; padding: 0; text-align: left; cursor: pointer; font-family: inherit; }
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
.arrows path.hit { stroke: transparent; stroke-width: 14; pointer-events: stroke; cursor: pointer; }
.arrows path.is-hot { stroke-width: 2.6; }
.map .epic-comment { position: absolute; z-index: 2; font-size: 11px; padding: 2px 6px; }
#comment-epic { margin: 0 0 12px; }
.epic-link { font-weight: 700; }
.revision-box { position: sticky; top: 0; z-index: 2; margin: 0 0 16px; padding: 0 0 12px; border-bottom: 1px solid #e7e5e4; background: #fff; }
.revision-box h2 { margin: 0 0 8px; font-size: 16px; }
.revision-box ul { margin: 0 0 8px; padding-left: 18px; }
.revision-box .history { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
.revision-box button { font: inherit; cursor: pointer; }
.revision-error { color: #b91c1c; font-size: 12px; }
.approval-box { margin: 0 0 16px; padding: 0 0 12px; border-bottom: 1px solid #e7e5e4; }
.approval-box h2 { margin: 0 0 8px; font-size: 16px; }
.approval-box button { font: inherit; cursor: pointer; }
.approval-error { color: #b91c1c; font-size: 12px; }
.approval-ok { color: #0f766e; font-size: 13px; }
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
  var commentsCfg = null;
  var commentsNode = document.getElementById('map-comments');
  if (commentsNode) {
    try { commentsCfg = JSON.parse(commentsNode.textContent || 'null'); } catch (e) { commentsCfg = null; }
  }
  var comments = [];
  function cardId(node) { return node.getAttribute('data-card'); }
  function hideDetails() {
    var articles = panel.querySelectorAll('.detail');
    for (var i = 0; i < articles.length; i++) articles[i].hidden = true;
  }
  function setPressed(id) {
    for (var k = 0; k < cards.length; k++) {
      if (id && cardId(cards[k]) === id) cards[k].setAttribute('aria-pressed', 'true');
      else cards[k].setAttribute('aria-pressed', 'false');
    }
  }
  function hotPaths(from, to, card) {
    var paths = document.querySelectorAll('.arrows path');
    for (var j = 0; j < paths.length; j++) {
      var p = paths[j];
      var hot = (from && to && p.getAttribute('data-from') === from && p.getAttribute('data-to') === to)
        || (card && (p.getAttribute('data-from') === card || p.getAttribute('data-to') === card));
      if (hot) p.classList.add('is-hot'); else p.classList.remove('is-hot');
    }
  }
  function setHash(value, updateHash) {
    if (!updateHash) return;
    if (!value) {
      if (history.replaceState) history.replaceState(null, '', location.pathname + location.search);
    } else if (history.replaceState) history.replaceState(null, '', '#' + value);
  }
  function showArticle(article, updateHash, hash) {
    hideDetails();
    if (article) { article.hidden = false; if (hint) hint.hidden = true; }
    else if (hint) hint.hidden = false;
    setHash(hash, updateHash);
    if (article) fillThread(article);
  }
  function show(id, updateHash) {
    var article = id ? document.getElementById('detail-' + id) : null;
    hotPaths('', '', id);
    setPressed(id);
    showArticle(article, updateHash, id);
  }
  function showSlice(id, updateHash) {
    hotPaths('', '', '');
    setPressed('');
    showArticle(document.getElementById('detail-slice-' + id), updateHash, 'slice:' + id);
  }
  function showDep(from, to, updateHash) {
    hotPaths(from, to, '');
    setPressed('');
    showArticle(document.getElementById('detail-dep-' + from + '-' + to), updateHash, 'dep:' + from + '->' + to);
  }
  function showEpic(updateHash) {
    hotPaths('', '', '');
    setPressed('');
    showArticle(document.getElementById('detail-epic-root'), updateHash, 'epic');
  }
  function commentsFor(kind, id) {
    return comments.filter(function (c) { return c.target && c.target.kind === kind && c.target.id === id; });
  }
  function fillThread(article) {
    var thread = article.querySelector('.thread');
    if (!thread) return;
    var kind = thread.getAttribute('data-thread-kind');
    var id = thread.getAttribute('data-thread-id');
    var list = commentsFor(kind, id);
    var html = '<h3>Comments</h3>';
    if (!list.length) html += '<p class="hint">No comments on this yet.</p>';
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      html += '<div class="comment" data-comment="' + c.id + '"><div class="who">' + escapeHtml(c.author) +
        '</div><div class="when">' + escapeHtml(c.createdAt) + '</div><p>' + escapeHtml(c.text) + '</p></div>';
    }
    if (commentsCfg && !commentsCfg.readOnly) {
      html += '<form class="comment-form"><label>Leave a comment<textarea name="text" required maxlength="2000"></textarea></label>' +
        '<button type="submit">Comment</button><p class="comment-error" hidden></p></form>';
    }
    var panelTop = panel.scrollTop;
    thread.innerHTML = html;
    panel.scrollTop = panelTop;
    var form = thread.querySelector('form');
    if (form) form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var text = form.querySelector('textarea').value;
      var err = form.querySelector('.comment-error');
      fetch(commentsCfg.commentsUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ target: { kind: kind, id: id }, text: text })
      }).then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); })
        .then(function (out) {
          if (!out.ok) {
            err.hidden = false;
            err.textContent = (out.body && (out.body.errors || [out.body.error])) ? (out.body.errors || [out.body.error]).join(' ') : 'Could not save the comment.';
            return;
          }
          return loadComments().then(function () { fillThread(article); paintAnchors(); });
        });
    });
  }
  function escapeHtml(value) {
    return String(value || '').replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function paintAnchors() {
    var map = document.querySelector('.map');
    if (!map) return;
    var old = map.querySelectorAll('.anchor');
    for (var i = 0; i < old.length; i++) old[i].remove();
    var counts = {};
    comments.forEach(function (c) {
      var key = c.target.kind + ':' + c.target.id;
      counts[key] = (counts[key] || 0) + 1;
    });
    Object.keys(counts).forEach(function (key) {
      var parts = key.split(':');
      var kind = parts[0];
      var id = parts.slice(1).join(':');
      var n = counts[key];
      var pin = document.createElement('span');
      pin.className = 'anchor';
      pin.setAttribute('data-anchor', key);
      pin.textContent = String(n);
      if (kind === 'demo' || kind === 'epic') {
        var card = document.querySelector('.card[data-card="' + id + '"]');
        if (!card && kind === 'epic') {
          pin.style.left = '8px';
          pin.style.top = '8px';
          map.appendChild(pin);
          return;
        }
        if (!card) return;
        pin.style.left = (parseFloat(card.style.left) + parseFloat(card.style.width) - 10) + 'px';
        pin.style.top = (parseFloat(card.style.top) - 8) + 'px';
        map.appendChild(pin);
      } else if (kind === 'slice') {
        var label = document.querySelector('.label[data-lane="' + id + '"]');
        if (!label) return;
        pin.style.left = (parseFloat(label.style.left) + parseFloat(label.style.width) - 8) + 'px';
        pin.style.top = (parseFloat(label.style.top) - 8) + 'px';
        map.appendChild(pin);
      } else if (kind === 'dependency') {
        var ends = id.split('->');
        var path = document.querySelector('.arrows path[data-from="' + ends[0] + '"][data-to="' + ends[1] + '"]:not(.hit)');
        if (!path || !path.getPointAtLength) return;
        var pt = path.getPointAtLength(path.getTotalLength() / 2);
        pin.style.left = (pt.x - 8) + 'px';
        pin.style.top = (pt.y - 8) + 'px';
        map.appendChild(pin);
      }
    });
  }
  function loadComments() {
    if (!commentsCfg) return Promise.resolve();
    return fetch(commentsCfg.commentsUrl, { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : { comments: [] }; })
      .then(function (body) { comments = body.comments || []; paintAnchors(); });
  }
  var approvalNode = document.getElementById('map-approval');
  var approvalCfg = null;
  if (approvalNode) {
    try { approvalCfg = JSON.parse(approvalNode.textContent || 'null'); } catch (e) { approvalCfg = null; }
  }
  var approveBtn = document.getElementById('approve-map');
  if (approveBtn && approvalCfg && approvalCfg.approveUrl) {
    approveBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      var err = document.getElementById('approval-error');
      fetch(approvalCfg.approveUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ revision: approvalCfg.revision, start: true })
      })
        .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, status: res.status, body: body }; }); })
        .then(function (out) {
          if (!out.ok) {
            if (err) {
              err.hidden = false;
              err.textContent = (out.body && (out.body.errors || [out.body.error])) ? (out.body.errors || [out.body.error]).join(' ') : 'Approval was refused.';
            }
            return;
          }
          if (out.body.start && !out.body.start.started) sessionStorage.setItem(startKey, (out.body.start.errors || ['Flo could not be started.']).join(' '));
          location.reload();
        });
    });
  }
  var startKey = 'start-failed:' + location.pathname;
  var notStarted = document.getElementById('start-error');
  var why = notStarted && sessionStorage.getItem(startKey);
  if (why) {
    sessionStorage.removeItem(startKey);
    notStarted.hidden = false;
    notStarted.textContent = 'The map is approved. Building did not start: ' + why + ' Use the button above to start it.';
  }
  var sendBtn = document.getElementById('send-archie');
  if (sendBtn && commentsCfg && commentsCfg.sendUrl) {
    sendBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      var err = document.getElementById('revision-error');
      fetch(commentsCfg.sendUrl, { method: 'POST', credentials: 'same-origin' })
        .then(function (res) { return res.json().then(function (body) { return { ok: res.ok, body: body }; }); })
        .then(function (out) {
          if (!out.ok) {
            if (err) {
              err.hidden = false;
              err.textContent = (out.body && (out.body.errors || [out.body.error])) ? (out.body.errors || [out.body.error]).join(' ') : 'Could not send the comments to Archie.';
            }
            return;
          }
          if (out.body && out.body.href) location.href = out.body.href;
        });
    });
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
  Array.prototype.slice.call(document.querySelectorAll('.label')).forEach(function (node) {
    node.addEventListener('click', function (ev) {
      ev.preventDefault();
      showSlice(node.getAttribute('data-lane'), true);
    });
  });
  Array.prototype.slice.call(document.querySelectorAll('.arrows path.hit')).forEach(function (node) {
    node.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      showDep(node.getAttribute('data-from'), node.getAttribute('data-to'), true);
    });
  });
  Array.prototype.slice.call(document.querySelectorAll('.epic-comment')).forEach(function (node) {
    node.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      var kind = node.getAttribute('data-kind');
      if (kind === 'epic-root') showEpic(true);
      else show(node.getAttribute('data-card'), true);
    });
  });
  var epicBtn = document.getElementById('comment-epic');
  if (epicBtn) epicBtn.addEventListener('click', function (ev) {
    ev.preventDefault();
    showEpic(true);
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
    if (id.indexOf('slice:') === 0) { showSlice(id.slice(6), false); return; }
    if (id.indexOf('dep:') === 0) {
      var pair = id.slice(4).split('->');
      if (pair.length === 2) showDep(pair[0], pair[1], false);
      return;
    }
    if (id === 'epic') { showEpic(false); return; }
    var node = document.querySelector('.card[data-card="' + id + '"]');
    if (!node || node.tagName === 'A') return;
    show(id, false);
    node.focus({ preventScroll: true });
  }
  window.addEventListener('hashchange', fromHash);
  loadComments().then(fromHash);
})();
`.trim();

export function renderHtml(map: NormalizedMap, layout: MapLayout, theme: MapTheme, links: PageLinks = {}): string {
  const arrows = layout.edges.map((e) =>
    `<path data-edge="${esc(e.from)}-${esc(e.to)}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${e.d}" marker-end="url(#arrowhead)"/>` +
    `<path class="hit" data-edge="${esc(e.from)}-${esc(e.to)}" data-from="${esc(e.from)}" data-to="${esc(e.to)}" d="${e.d}"/>`,
  ).join('');
  const labels = layout.labels.map((l) =>
    `<button type="button" class="label" data-lane="${esc(l.lane_id)}" style="left:${l.x}px;top:${l.y}px;width:${l.w}px;color:${l.color}">${linesHtml(l.lines, 'label-line')}</button>`,
  ).join('');
  const phases = layout.phases.map((p) =>
    `<div class="phase" data-phase="${p.phase}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px">` +
    `<span class="phase-title">${esc(p.title)}</span>${linesHtml(p.summary, 'phase-sum')}</div>`,
  ).join('');
  const cards = layout.cards.map((c) => cardHtml(c, theme, links.epicHrefs?.[c.card.id])).join('');
  const commentPins = links.comments && !links.comments.readOnly
    ? layout.cards.filter((c) => !!links.epicHrefs?.[c.card.id]).map((c) =>
      `<button type="button" class="epic-comment" data-kind="epic" data-card="${esc(c.card.id)}" style="left:${c.x + c.w - 72}px;top:${c.y + c.h - 22}px">Comment</button>`,
    ).join('')
    : '';
  const details = [...map.cards].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id))
    .map((c) => detailArticle(map, c, links.epicHrefs?.[c.id])).join('')
    + map.lanes.map((lane) => sliceArticle(map, lane)).join('')
    + map.edges.map((edge) => dependencyArticle(map, edge)).join('')
    + (map.kind === 'epic-map' ? epicArticle(map) : '');
  const legend = map.kind === 'epic-map'
    ? `<div class="legend"><span><i class="swatch" style="background:${theme.colors.badges.INTERACTIVE.fill}"></i>Interactive</span>` +
      `<span><i class="swatch" style="background:${theme.colors.badges.DETERMINISTIC.fill}"></i>Deterministic</span>` +
      `<span><i class="swatch" style="background:${theme.colors.lanes.merge}"></i>Merge point</span></div>`
    : `<div class="legend"><span><i class="swatch" style="background:${theme.colors.lanes.merge}"></i>Merge point</span></div>`;
  const embed = (value: string) => value.replace(/</g, '\\u003c');
  const source = embed(JSON.stringify(map.source, null, 2));
  const themeJson = embed(canonicalTheme(theme));
  const commentsJson = links.comments ? embed(JSON.stringify(links.comments)) : '';
  const approval = links.approval;
  const approvalJson = approval ? embed(JSON.stringify(approval)) : '';
  const approvalBox = approval
    ? `<div class="approval-box" id="approval-box">` +
      `<h2>Approval</h2>` +
      (approval.locked
        ? `<p class="approval-ok">This epic map is locked at revision ${approval.lockedRevision ?? approval.revision}. ${esc(approval.approvedBy ?? '')} approved it as ${esc(approval.approvedRole ?? '')}${approval.throughAi ? `, through their AI, &ldquo;${esc(approval.throughAi)}&rdquo;` : ''}.</p>` +
          `<p>${esc(approval.flowProgress ?? 'Flo has taken over the work.')}</p>` +
          '<p class="approval-error" id="start-error" role="alert" hidden></p>' +
          (approval.flowResult ? `<p>${esc(approval.flowResult)}</p>` : '')
        : `<p>Signed in as ${esc(approval.actor)}${approval.role ? ` · role ${esc(approval.role)}` : ''}.</p>` +
          `<p>Approve the revision the team agreed on. That locks it, and Flo starts building.</p>` +
          (approval.canApprove
            ? `<p><button type="button" id="approve-map">Approve and start building</button> <span class="hint">Revision ${approval.revision}</span></p><p class="approval-error" id="approval-error" hidden></p>`
            : `<p class="hint">Open the current revision to approve the map the team agreed on.</p>`)) +
      `</div>`
    : '';
  const revision = links.revision;
  const revisionBox = revision
    ? `<div class="revision-box" id="revision-box">` +
      `<p class="meta">Revision ${revision.viewing} of ${revision.current}</p>` +
      `<h2>What changed</h2>` +
      `<ul>${revision.summary.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` +
      (revision.viewing !== revision.current
        ? `<p class="hint">You are viewing an earlier revision. The current map is revision ${revision.current}.</p>`
        : '') +
      `<p class="history">${revision.history.map((item) =>
        item.revision === revision.viewing
          ? `<span>Revision ${item.revision}</span>`
          : `<a href="${esc(item.href)}">Revision ${item.revision}</a>`,
      ).join('')}</p>` +
      (revision.canSend
        ? `<p><button type="button" id="send-archie">Send comments to Archie</button></p><p class="revision-error" id="revision-error" hidden></p>`
        : '') +
      `</div>`
    : '';
  const commentsOpen = Boolean(links.comments && !links.comments.readOnly);
  const hint = map.kind === 'epic-map'
    ? (commentsOpen
      ? 'Select a demo, slice, or dependency to read it in the sidebar and leave a comment.'
      : 'Select a demo to read it in the sidebar.')
    : links.epicHrefs && Object.keys(links.epicHrefs).length
      ? 'Select an epic to open its epic map.'
      : 'Select an epic to read it in the sidebar.';
  const epicComment = map.kind === 'epic-map' && commentsOpen
    ? `<p><button type="button" class="epic-comment" id="comment-epic">Comment on this epic</button></p>`
    : '';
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
    epicComment +
    legend +
    `<div class="map" style="width:${layout.width}px;height:${layout.height}px">\n` +
    `<svg class="arrows" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" aria-hidden="true">` +
    `<defs><marker id="arrowhead" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">` +
    `<path d="M0 0 L8 4 L0 8 Z" fill="${theme.colors.arrow}"/></marker></defs>${arrows}</svg>\n` +
    labels + phases + cards + commentPins +
    `\n</div>\n</main>\n<aside class="panel" id="detail-panel" aria-live="polite">\n` +
    revisionBox +
    approvalBox +
    `<p class="hint" id="detail-hint">${hint}</p>\n` +
    details +
    `\n</aside>\n</div>\n` +
    `<script type="application/json" id="source-map">${source}</script>\n` +
    `<script type="application/json" id="source-theme">${themeJson}</script>\n` +
    (commentsJson ? `<script type="application/json" id="map-comments">${commentsJson}</script>\n` : '') +
    (approvalJson ? `<script type="application/json" id="map-approval">${approvalJson}</script>\n` : '') +
    `<script>\n${SCRIPT}\n</script>\n</body>\n</html>\n`
  );
}
