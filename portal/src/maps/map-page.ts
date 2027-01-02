// The portal's map page: the page the intent map skill draws, unchanged, with the portal's own parts around it
// (docs/archie-intent-map.md, section 11). Everything between <!--portal--> and <!--/portal--> is the portal's;
// without those parts the page is the skill's, byte for byte.

import { checkMap } from '../../../packages/map-design-system/src/validate.ts';
import { normalizeMap, type NormalizedMap } from '../../../packages/map-design-system/src/model.ts';
import { renderMapHtml, type PageLinks } from '../../../packages/map-design-system/src/render.ts';
import { esc } from '../../../packages/map-design-system/src/wrap.ts';
import { MapDrawError, MAX_MAP_CARDS, MAX_MAP_EDGES, mapDrawer, type MapDrawer } from './draw.ts';
import { PANEL_STYLE, PANELS_HERE, withGoPanel } from './go-panel.ts';

const CSS = `
.pm-bar { max-width: 1440px; margin: 0 auto 14px; display: flex; flex-wrap: wrap; gap: 6px 14px; align-items: center; font-size: 13px; }
.pm-bar nav { display: flex; flex-wrap: wrap; gap: 8px; margin-right: auto; }
.pm-bar form { margin: 0; }
.pm-bar a, .pm-box a, .map-panel a, .pm-tray a { color: var(--text); }
.pm-boxes { max-width: 1440px; margin: 0 auto 14px; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 14px; }
.pm-boxes:empty { display: none; }
.pm-box { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 20px; font-size: 14px; overflow-wrap: anywhere; min-width: 0; }
.pm-box h2 { margin: 0 0 8px; font-size: 15px; font-weight: 800; }
.pm-box h3, .pm-thread h3 { margin: 14px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--text-muted); }
.pm-box p { margin: 0 0 8px; }
.pm-box ul { margin: 0 0 8px; padding-left: 18px; }
.pm-box .meta, .hint { color: var(--text-muted); font-size: 13px; }
.pm-box .history { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 13px; }
.approval-ok { font-weight: 700; }
.pm-error { color: #b91c1c; font-size: 13px; }
.pm-bar button, .pm-box button, .pm-thread button, .map-panel button { font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; background: var(--surface-subtle); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 6px 12px; }
#approve-map, #flow-go { background: var(--text); color: var(--bg); border-color: var(--text); }
#map-comments-panel { max-width: 1440px; margin: 20px auto 0; }
#comment-target { font: inherit; font-size: 13px; width: 100%; max-width: 640px; padding: 6px; display: block; margin-top: 4px; }
.pm-comment { border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin: 0 0 8px; background: var(--surface-subtle); font-size: 13px; overflow-wrap: anywhere; }
.pm-comment .who { font-weight: 700; }
.pm-comment .when { font-size: 11px; color: var(--text-muted); }
.pm-comment p { margin: 4px 0 0; }
.pm-thread { max-width: 640px; }
.pm-thread form { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; margin: 8px 0 0; font-size: 13px; }
.pm-thread label { width: 100%; }
.pm-thread textarea { display: block; width: 100%; min-height: 72px; font: inherit; padding: 8px; margin-top: 4px; }
.pm-hit { stroke: transparent; stroke-width: 14; fill: none; cursor: pointer; }
.pm-can-comment .lane-band text { cursor: pointer; }
body.tray-open { padding-right: calc(min(440px, 92vw) + 24px); }
body.tray-open .page-shell { margin-right: auto; }
@media (max-width: 760px) { body { padding: 14px 12px 32px; } body.tray-open { padding-right: 12px; } .pm-box { padding: 12px 14px; } }
`;

/** The portal's own part of the page. It is the same for every map, so the browser can be told to run only this. */
export const MAP_PAGE_SCRIPT = `
(function () {
  function read(id) {
    var node = document.getElementById(id);
    try { return node ? JSON.parse(node.textContent || 'null') : null; } catch (e) { return null; }
  }
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function all(selector, root) { return Array.prototype.slice.call((root || document).querySelectorAll(selector)); }
  function post(url, body, errorId, fallback, done, refused) {
    var err = typeof errorId === 'string' ? document.getElementById(errorId) : errorId;
    var failed = function (text) { if (err) { err.hidden = false; err.textContent = text; } if (refused) refused(); };
    var init = { method: 'POST', credentials: 'same-origin' };
    if (body) { init.headers = { 'content-type': 'application/json' }; init.body = JSON.stringify(body); }
    fetch(url, init)
      .then(function (res) { return res.json().then(function (out) { return { ok: res.ok, body: out || {} }; }); })
      .then(function (out) {
        if (!out.ok) { failed((out.body.errors || [out.body.message || out.body.error || fallback]).join(' ')); return; }
        if (err) err.hidden = true;
        done(out.body);
      })
      .catch(function () { failed(fallback); });
  }

  var tray = document.getElementById('detail-panel');
  var svg = document.querySelector('.epic-map-svg');
  var cards = all('.map-card');
  var initiative = !!svg && svg.getAttribute('data-kind') === 'initiative-map';
  var cfg = read('map-comments');
  var approval = read('map-approval');
  var epicLinks = read('map-epic-links') || {};
  var select = document.getElementById('comment-target');
  var comments = [];
  var threads = [];
  /** Comments being written, by what they are about, so closing a panel loses none. */
  var unsent = Object.create(null);
  /** The card whose panel is open. */
  var shown = '';

  function keyOf(target) { return target.kind + ':' + target.id; }
  function optionOf(key) {
    if (!select) return null;
    for (var i = 0; i < select.options.length; i++) if (select.options[i].value === key) return select.options[i];
    return null;
  }
  function commentHtml(c, named) {
    var option = named ? optionOf(keyOf(c.target)) : null;
    return '<div class="pm-comment" data-comment="' + esc(c.id) + '"><div class="who">' + esc(c.author) +
      '</div><div class="when">' + esc(c.createdAt) + (named ? ' · ' + esc(option ? option.textContent : c.target.id) : '') +
      '</div><p>' + esc(c.text) + '</p></div>';
  }
  function fillLists() {
    threads = threads.filter(function (t) { return document.contains(t.list); });
    threads.forEach(function (t) {
      var list = comments.filter(function (c) { return c.target && keyOf(c.target) === t.key; });
      t.list.innerHTML = list.length ? list.map(function (c) { return commentHtml(c, false); }).join('') : '<p class="hint">No comments on this yet.</p>';
    });
    var every = document.getElementById('all-comments');
    if (every) every.innerHTML = comments.length ? comments.map(function (c) { return commentHtml(c, true); }).join('') : '<p class="hint">No comments on this map yet.</p>';
    all('.pm-comment-count').forEach(function (n) { n.textContent = String(comments.length); });
  }
  /** The comments on one part of the map, and the form for a new one. */
  function thread(key) {
    var at = key.indexOf(':');
    var target = { kind: key.slice(0, at), id: key.slice(at + 1) };
    var box = document.createElement('div');
    box.className = 'pm-thread';
    box.setAttribute('data-thread-kind', target.kind);
    box.setAttribute('data-thread-id', target.id);
    box.innerHTML = '<h3>Comments</h3><div></div>' + (cfg.readOnly ? '' :
      '<form><label>Leave a comment<textarea name="text" required maxlength="2000"></textarea></label>' +
      '<button type="submit">Comment</button><p class="pm-error" role="alert" hidden></p></form>');
    threads.push({ key: key, list: box.children[1] });
    var form = box.querySelector('form');
    var text = form && form.querySelector('textarea');
    if (form) text.value = unsent[key] || '';
    if (form) text.addEventListener('input', function () { unsent[key] = text.value; });
    if (form) form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var sent = text.value;
      post(cfg.commentsUrl, { target: target, text: sent }, form.querySelector('.pm-error'), 'Could not save the comment.', function () {
        // The same part can be open in the panel and under the map; what was typed since stays.
        if (unsent[key] === sent) delete unsent[key];
        all('.pm-thread').forEach(function (other) {
          var field = other.querySelector('textarea');
          if (field && other.getAttribute('data-thread-kind') + ':' + other.getAttribute('data-thread-id') === key && field.value === sent) field.value = '';
        });
        load();
      });
    });
    return box;
  }
  function setHash(value) {
    if (history.replaceState) history.replaceState(null, '', value ? '#' + value : location.pathname + location.search);
  }
  function hashNow() {
    var id = (location.hash || '').slice(1);
    try { return decodeURIComponent(id); } catch (e) { return id; }
  }
  function hashOf(key) {
    if (key.indexOf('slice:') === 0) return key;
    if (key.indexOf('dependency:') === 0) return 'dep:' + key.slice(11);
    var option = optionOf(key);
    return option && option.hasAttribute('data-root') ? 'epic' : key.slice(key.indexOf(':') + 1);
  }
  /** Shows one part of the map in the comments section. */
  function pick(key, go) {
    var option = optionOf(key);
    if (!option) return false;
    select.value = key;
    document.getElementById('comment-about').textContent = option.getAttribute('data-about') || '';
    var place = document.getElementById('comment-thread');
    place.innerHTML = '';
    place.appendChild(thread(key));
    fillLists();
    if (go) {
      setHash(hashOf(key));
      document.getElementById('map-comments-panel').scrollIntoView({ block: 'start' });
      var text = place.querySelector('textarea');
      if (text) text.focus({ preventScroll: true });
    }
    return true;
  }

  /** The skill's own panel for the selected card, with the portal's links and comments added at its end. */
  function onTray() {
    var card = document.querySelector('.map-card.is-selected');
    if (!tray || tray.hidden || !card) {
      if (shown && hashNow() === shown) setHash('');
      shown = '';
      return;
    }
    if (tray.querySelector('.pm-tray')) return;
    var id = card.getAttribute('data-card-id');
    var part = document.createElement('div');
    part.className = 'pm-tray';
    if (initiative) {
      var to = Object.prototype.hasOwnProperty.call(epicLinks, id) ? epicLinks[id] : '';
      // The map names a file; here the epic map is a page of this portal.
      all('a[href]', tray).forEach(function (a) { a.replaceWith(document.createTextNode(a.textContent.replace(/ →$/, ''))); });
      if (to) {
        var link = document.createElement('a');
        link.href = to;
        link.className = 'epic-link';
        link.textContent = 'Open epic map →';
        part.appendChild(link);
      }
    }
    tray.appendChild(part);
    if (cfg) { part.appendChild(thread((initiative ? 'epic:' : 'demo:') + id)); fillLists(); }
    shown = id;
    setHash(id);
  }

  function pin(key, count) {
    var at = key.indexOf(':');
    var kind = key.slice(0, at);
    var id = key.slice(at + 1);
    var x, y;
    var option = optionOf(key);
    if (option && option.hasAttribute('data-root')) {
      // The epic as a whole: after the map's title.
      var title = svg.querySelector('text');
      if (!title) return;
      var line = title.getBBox();
      x = line.x + line.width + 18;
      y = line.y + line.height / 2;
    } else if (kind === 'demo' || kind === 'epic' || kind === 'slice') {
      var within = kind === 'slice' ? all('.lane-band').filter(function (n) { return n.getAttribute('data-lane-id') === id; })[0]
        : cards.filter(function (n) { return n.getAttribute('data-card-id') === id; })[0];
      var shape = within && (within.querySelector('.card-bg') || within.querySelector('rect'));
      if (!shape) return;
      var box = shape.getBBox();
      x = kind === 'slice' ? box.x + 7 : box.x + box.width;
      y = box.y;
    } else {
      var path = all('.pm-hit').filter(function (n) { return n.getAttribute('data-key') === key; })[0];
      if (!path) return;
      var mid = path.getPointAtLength(path.getTotalLength() / 2);
      x = mid.x;
      y = mid.y;
    }
    var ns = 'http://www.w3.org/2000/svg';
    var g = document.createElementNS(ns, 'g');
    g.setAttribute('class', 'pm-pin');
    g.setAttribute('data-anchor', key);
    g.setAttribute('pointer-events', 'none');
    g.innerHTML = '<circle cx="' + x + '" cy="' + y + '" r="10" fill="var(--text)" stroke="var(--bg)" stroke-width="2"></circle>' +
      '<text x="' + x + '" y="' + (y + 4) + '" text-anchor="middle" font-size="11" font-weight="700" fill="var(--bg)">' + count + '</text>';
    svg.appendChild(g);
  }
  function load() {
    if (!cfg) return Promise.resolve();
    return fetch(cfg.commentsUrl, { credentials: 'same-origin' })
      .then(function (res) { return res.ok ? res.json() : { comments: [] }; })
      .then(function (body) {
        comments = body.comments || [];
        fillLists();
        if (!svg) return;
        all('.pm-pin').forEach(function (n) { n.remove(); });
        var counts = {};
        comments.forEach(function (c) { counts[keyOf(c.target)] = (counts[keyOf(c.target)] || 0) + 1; });
        Object.keys(counts).forEach(function (key) { pin(key, counts[key]); });
      });
  }

  if (tray) new MutationObserver(onTray).observe(tray, { childList: true });
  if (select && svg) {
    document.body.classList.add('pm-can-comment');
    all('.lane-band').forEach(function (band) {
      all('text', band).forEach(function (label) {
        label.addEventListener('click', function () { pick('slice:' + band.getAttribute('data-lane-id'), true); });
      });
    });
    // The skill's lines are thin; a wide, unseen line on top of each makes it easy to select.
    all('.edge-path').forEach(function (path) {
      var key = 'dependency:' + path.getAttribute('data-from') + '->' + path.getAttribute('data-to');
      if (!optionOf(key)) return;
      var hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hit.setAttribute('class', 'pm-hit');
      hit.setAttribute('d', path.getAttribute('d'));
      hit.setAttribute('data-key', key);
      hit.addEventListener('click', function () { pick(key, true); });
      path.parentNode.appendChild(hit);
    });
    select.addEventListener('change', function () { pick(select.value, false); setHash(hashOf(select.value)); });
    pick(select.value, false);
  }
  function pickEpic() {
    var root = select && select.querySelector('option[data-root]');
    if (root) pick(root.value, true);
  }
  var epicButton = document.getElementById('comment-epic');
  if (epicButton && select) epicButton.addEventListener('click', function () {
    pickEpic();
  });
  var approve = document.getElementById('approve-map');
  if (approve && approval && approval.approveUrl) approve.addEventListener('click', function () {
    approve.disabled = true;
    post(approval.approveUrl, { revision: approval.revision, start: true }, 'approval-error', 'Approval was refused.', function (body) {
      if (body.start && !body.start.started) sessionStorage.setItem(startKey, (body.start.errors || ['Flo could not be started.']).join(' '));
      location.reload();
    }, function () { approve.disabled = false; });
  });
  var startKey = 'start-failed:' + location.pathname;
  var notStarted = document.getElementById('start-error');
  var why = notStarted && sessionStorage.getItem(startKey);
  if (why) {
    sessionStorage.removeItem(startKey);
    notStarted.hidden = false;
    notStarted.textContent = 'The map is approved. Building did not start: ' + why + ' Use the button above to start it.';
  }
  var send = document.getElementById('send-archie');
  if (send && cfg && cfg.sendUrl) send.addEventListener('click', function () {
    post(cfg.sendUrl, null, 'revision-error', 'Could not send the comments to Archie.', function (body) { if (body.href) location.href = body.href; });
  });

  // The arrow keys, Home and End move between the cards.
  document.addEventListener('keydown', function (ev) {
    var from = document.activeElement;
    var at = cards.indexOf(from);
    if (at < 0 || ev.altKey || ev.ctrlKey || ev.metaKey) return;
    var to = null;
    if (ev.key === 'Home') to = cards[0];
    else if (ev.key === 'End') to = cards[cards.length - 1];
    else {
      var dx = ev.key === 'ArrowRight' ? 1 : ev.key === 'ArrowLeft' ? -1 : 0;
      var dy = ev.key === 'ArrowDown' ? 1 : ev.key === 'ArrowUp' ? -1 : 0;
      if (!dx && !dy) return;
      var a = from.getBoundingClientRect();
      var best = Infinity;
      cards.forEach(function (card) {
        var b = card.getBoundingClientRect();
        var x = b.left - a.left;
        var y = b.top - a.top;
        var ahead = dx ? x * dx : y * dy;
        if (ahead <= 4 || (dy && Math.abs(x) > 4)) return;
        var far = dx ? ahead * 10 + Math.abs(y) : ahead;
        if (far < best) { best = far; to = card; }
      });
    }
    ev.preventDefault();
    if (to) to.focus({ preventScroll: true });
  });

  function fromHash() {
    var id = hashNow();
    if (!id) return;
    if (id === 'epic') { pickEpic(); return; }
    if (id.indexOf('slice:') === 0) { pick(id, true); return; }
    if (id.indexOf('dep:') === 0) { pick('dependency:' + id.slice(4), true); return; }
    var card = cards.filter(function (n) { return n.getAttribute('data-card-id') === id; })[0];
    if (!card || card.classList.contains('is-selected')) return;
    card.focus({ preventScroll: true });
    card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  }
  window.addEventListener('hashchange', fromHash);
  load().then(fromHash, fromHash);
})();
`;

function crumbs(map: NormalizedMap, links: PageLinks): string {
  const to = [
    links.mapsHref ? `<a href="${esc(links.mapsHref)}">Maps</a>` : '',
    map.kind === 'epic-map' && links.initiativeHref ? `<a href="${esc(links.initiativeHref)}">${esc(links.initiativeTitle ?? 'Initiative')}</a>` : '',
    `<span>${map.kind === 'initiative-map' ? 'Initiative' : 'Epic'}: ${esc(map.title)}</span>`,
  ].filter(Boolean);
  return `<nav aria-label="Breadcrumb">${to.join('<span aria-hidden="true">/</span>')}</nav>`;
}

function revisionBox(r: NonNullable<PageLinks['revision']>): string {
  return `<section class="pm-box revision-box" id="revision-box"><p class="meta">Revision ${r.viewing} of ${r.current}</p><h2>What changed</h2>` +
    `<ul>${r.summary.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>` +
    (r.viewing !== r.current ? `<p class="hint">You are viewing an earlier revision. The current map is revision ${r.current}.</p>` : '') +
    `<p class="history">${r.history.map((item) => (item.revision === r.viewing ? `<span>Revision ${item.revision}</span>` : `<a href="${esc(item.href)}">Revision ${item.revision}</a>`)).join('')}</p>` +
    (r.canSend ? '<p><button type="button" id="send-archie">Send comments to Archie</button></p><p class="pm-error" id="revision-error" role="alert" hidden></p>' : '') +
    '</section>';
}

function approvalBox(a: NonNullable<PageLinks['approval']>): string {
  return '<section class="pm-box approval-box" id="approval-box"><h2>Approval</h2>' +
    (a.locked
      ? `<p class="approval-ok">This epic map is locked at revision ${a.lockedRevision ?? a.revision}. ${esc(a.approvedBy ?? '')} approved it as ${esc(a.approvedRole ?? '')}${a.throughAi ? `, through their AI, &ldquo;${esc(a.throughAi)}&rdquo;` : ''}.</p>` +
        `<p>${esc(a.flowProgress ?? 'Flo has taken over the work.')}</p>` +
        '<p class="pm-error" id="start-error" role="alert" hidden></p>' +
        (a.flowResult ? `<p>${esc(a.flowResult)}</p>` : '')
      : `<p>Signed in as ${esc(a.actor)}${a.role ? ` · role ${esc(a.role)}` : ''}.</p>` +
        '<p>Approve the revision the team agreed on. That locks it, and Flo starts building.</p>' +
        (a.canApprove
          ? `<p><button type="button" id="approve-map">Approve and start building</button> <span class="hint">Revision ${a.revision}</span></p><p class="pm-error" id="approval-error" role="alert" hidden></p>`
          : '<p class="hint">Open the current revision to approve the map the team agreed on.</p>')) +
    '</section>';
}

/** Every part of the map a comment can be about, as targetExists (catalog.ts) knows them. */
function commentTargets(map: NormalizedMap): string {
  const option = (kind: string, id: string, label: string, about = '', root = false) =>
    `<option value="${esc(`${kind}:${id}`)}"${about ? ` data-about="${esc(about)}"` : ''}${root ? ' data-root' : ''}>${esc(label)}</option>`;
  const group = (label: string, options: string[]) => (options.length ? `<optgroup label="${label}">${options.join('')}</optgroup>` : '');
  const cards = [...map.cards].sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
  const epicMap = map.kind === 'epic-map';
  const titleOf = (id: string) => map.cards.find((c) => c.id === id)?.title ?? id;
  const source = map.source as { epic?: { id?: string } };
  return (epicMap ? option('epic', source.epic?.id ?? map.title, `This epic: ${map.title}`, '', true) : '') +
    group(epicMap ? 'Demos' : 'Epics', cards.map((c) => (epicMap ? option('demo', c.id, `Demo ${c.index}. ${c.title}`) : option('epic', c.id, c.title)))) +
    group(epicMap ? 'Slices' : 'Tracks', map.lanes.map((l) => option('slice', l.id, `${l.kind === 'merge' ? 'Merge point' : epicMap ? 'Slice' : 'Track'}: ${l.name}`))) +
    group('Dependencies', map.edges.map((e) => option('dependency', `${e.from}->${e.to}`, `${titleOf(e.from)} → ${titleOf(e.to)}`, `${e.label}: ${e.intent}`)));
}

function commentsPanel(map: NormalizedMap, readOnly: boolean): string {
  const epicMap = map.kind === 'epic-map';
  return '<section class="pm-box" id="map-comments-panel"><h2>Comments (<span class="pm-comment-count">0</span>)</h2>' +
    `<p class="hint">Select ${epicMap ? 'a demo, slice, or dependency' : 'an epic, track, or dependency'} on the map, or choose it here, to read ${readOnly ? 'its comments' : 'its comments and leave one'}.</p>` +
    (epicMap && !readOnly ? '<p><button type="button" id="comment-epic">Comment on this epic</button></p>' : '') +
    `<label>About<select id="comment-target">${commentTargets(map)}</select></label><p class="hint" id="comment-about"></p>` +
    '<div id="comment-thread"></div><h3>All comments on this revision</h3><div id="all-comments"></div></section>';
}

const mine = (html: string) => `<!--portal-->${html}<!--/portal-->`;
const embed = (id: string, value: unknown) => `<script type="application/json" id="${id}">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;
const note = (html: string) => `<section id="map-note" class="map-panel" style="${PANEL_STYLE}">${html}</section>`;

/** Puts the portal's parts around the skill's page. */
export function aroundSkillPage(page: string, map: NormalizedMap, links: PageLinks, refused: string[] = []): string {
  const head = page.indexOf('</head>');
  const body = page.indexOf('<body>', head) + '<body>'.length;
  const end = page.lastIndexOf('</body>');
  if (head < 0 || body < '<body>'.length || end < body) throw new MapDrawError('the intent map skill gave no whole page');
  const epics = map.kind === 'initiative-map' && links.epicHrefs && Object.keys(links.epicHrefs).length ? links.epicHrefs : null;
  const boxes = (links.revision ? revisionBox(links.revision) : '') + (links.approval ? approvalBox(links.approval) : '') +
    (epics
      ? `<section class="pm-box" id="epic-maps"><h2>Epic maps</h2><ul>${map.cards.filter((c) => Object.hasOwn(epics, c.id)).map((c) => `<li><a class="epic-link" href="${esc(epics[c.id]!)}">${esc(c.title)}</a></li>`).join('')}</ul></section>`
      : '');
  const top = `<header class="pm-bar">${crumbs(map, links)}${links.comments ? '<a href="#map-comments-panel">Comments (<span class="pm-comment-count">0</span>)</a>' : ''}</header>${PANELS_HERE}` +
    (refused.length ? note(`The intent map skill's own rules are against this map: ${esc(refused[0]!)}${refused.length > 1 ? ` And ${refused.length - 1} more.` : ''}`) : '') +
    `<div class="pm-boxes">${boxes}</div>`;
  const bottom = (links.comments ? commentsPanel(map, Boolean(links.comments.readOnly)) + embed('map-comments', links.comments) : '') +
    (links.approval ? embed('map-approval', links.approval) : '') +
    (epics ? embed('map-epic-links', epics) : '') +
    `<script>${MAP_PAGE_SCRIPT}</script>`;
  return page.slice(0, head) + mine(`<style>${CSS}</style>`) + page.slice(head, body) + mine(top) + page.slice(body, end) + mine(bottom) + page.slice(end);
}

/**
 * The page for a stored map. The skill draws only maps that follow the map rules; one stored before
 * them, or drafted by the local stand-in, is shown in the portal's earlier design, and the page says so. Any other map the skill cannot draw is a MapDrawError.
 * `shown`: the same map with how far its demos are, for drawing only.
 */
export async function mapPage(data: unknown, links: PageLinks = {}, drawer: MapDrawer = mapDrawer, shown: unknown = data): Promise<string> {
  if (!checkMap(data, { stored: true }).ok)
    return withGoPanel(renderMapHtml(data, undefined, links), note('This map does not follow today\'s map rules, so the intent map skill cannot draw it. It is shown in the earlier design.'));
  const drawn = await drawer.draw(shown);
  return aroundSkillPage(drawn.html, normalizeMap(data), links, drawn.refused);
}

/** What is answered when a map cannot be drawn. */
export function mapNotDrawn(err: MapDrawError, back: string): { status: number; headers: Record<string, string>; page: string } {
  const [status, title, text] = err.code === 'map_too_large'
    ? [422, 'The map is too large to draw', `A map is drawn with at most ${MAX_MAP_CARDS} cards and ${MAX_MAP_EDGES} dependencies. The map itself is stored and unchanged. Have Archie split it into smaller maps.`]
    : err.code === 'map_draw_busy'
      ? [503, 'The map is not drawn yet', 'The portal is drawing many maps right now. Reload this page in a moment.']
      : [500, 'The map could not be drawn', "The map itself is stored and unchanged. Try again in a few minutes. If it stays like this, tell a fleet admin: the reason is in the portal's log."];
  return {
    status, headers: status === 503 ? { 'retry-after': '10' } : {},
    page: `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>` +
      '<style>body { font: 15px/1.5 system-ui, sans-serif; max-width: 640px; margin: 3rem auto; padding: 0 1rem; color: #1c1917; }</style></head>' +
      `<body><h1>${title}</h1><p>${text}</p><p><a href="${esc(back)}">Back</a></p></body></html>\n`,
  };
}
