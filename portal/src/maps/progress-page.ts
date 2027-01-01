// The page of an approved map's demos: what is done, in progress and waiting, and signing one off (docs/map-progress.md).
// It asks for the states again while it is open, so nobody has to refresh it.

import { PANEL_STYLE } from './go-panel.ts';
import { escapeHtml } from '../ui/html.ts';
import type { MapProgress } from './progress.ts';

/** How often an open page asks again. */
const EVERY_MS = 15_000;

const CSS = `
  body { font: 15px/1.45 system-ui, sans-serif; max-width: 880px; margin: 2rem auto; padding: 0 1rem; color: #1c1917; }
  a { color: #0f766e; }
  .demo { border: 1px solid #d6d3d1; border-left-width: 6px; border-radius: 8px; padding: 10px 14px; margin: 10px 0; }
  .demo h3 { margin: 0; font-size: 16px; }
  .demo p { margin: 6px 0; }
  .state { font-weight: 600; }
  .done { border-left-color: #15803d; } .done .state { color: #15803d; }
  .in_progress { border-left-color: #1d4ed8; } .in_progress .state { color: #1d4ed8; }
  .waiting { border-left-color: #b45309; } .waiting .state { color: #b45309; }
  .not_started .state { color: #57534e; }
  .quiet { color: #57534e; font-size: 13px; }
  table { border-collapse: collapse; } th, td { text-align: left; padding: 4px 16px 4px 0; }
  textarea, input, select { font: inherit; width: 100%; box-sizing: border-box; padding: 6px; }
  label { display: block; margin: 8px 0 4px; }
  button { font: inherit; padding: 5px 12px; margin: 6px 8px 0 0; }
  .problem { color: #b91c1c; }
`;

// Text from people, agents and maps is only ever set as text, never as HTML.
const SCRIPT = `
(function () {
  var root = document.getElementById('demos'), said = document.getElementById('said'), base = root.getAttribute('data-base'), map = root.getAttribute('data-map'), url = base + encodeURIComponent(map);
  var last = '', view = null, drafts = {}, opened = {};
  var NAMES = { done: 'Done', in_progress: 'In progress', waiting: 'Waiting', not_started: 'Not started' };
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; }
  function when(at) { return at ? new Date(at).toLocaleString() : ''; }
  function took(from, to) { var m = Math.max(0, Math.round((new Date(to) - new Date(from)) / 60000)); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min'; }
  function totals(list, note) {
    var t = el('table'), head = el('tr');
    ['Story', 'State', 'Started', 'Time taken', 'Cost'].forEach(function (h) { var c = el('th', '', h); c.scope = 'col'; head.appendChild(c); });
    t.appendChild(head);
    list.forEach(function (s) {
      var r = el('tr');
      [s.story, s.state.replace('_', ' '), when(s.started), !s.done ? 'Not done yet' : s.done === s.started ? 'Not known' : took(s.started, s.done), s.runs ? '$' + s.costUsd.toFixed(2) + (s.soFar ? ' so far' : '') : 'Not known yet'].forEach(function (v) { r.appendChild(el('td', '', v)); });
      t.appendChild(r);
    });
    root.appendChild(el('h2', '', 'Time and cost of each story'));
    root.appendChild(t);
    if (list.some(function (s) { return !s.runs; })) root.appendChild(el('p', '', note ? 'Why a cost is not known yet: ' + note : 'A cost is not known yet when no run is recorded for the story. Runs from before the portal could read costs are not counted.'));
    root.appendChild(el('p', 'quiet', 'The cost is that of the model calls the agents made for the story. Cloud resources are not in it. The time runs from the first start until the story was done.'));
  }
  function who(s) { return s.kind === 'agent' ? 'the agent ' + s.id : s.id; }
  // A redraw would take the cursor away, so it waits while somebody is in a field. What is typed elsewhere is kept.
  function typing() { var a = document.activeElement; return Boolean(a && root.contains(a) && /^(TEXTAREA|INPUT)$/.test(a.tagName)); }
  function fields() { return Array.prototype.slice.call(root.querySelectorAll('[data-key]')); }
  // Also kept when the form goes away for a while, because the demo is being worked on again.
  function keep() { fields().forEach(function (f) { drafts[f.getAttribute('data-key')] = f.value; }); }
  function restore() {
    fields().forEach(function (f) {
      var v = drafts[f.getAttribute('data-key')], d = f.parentNode;
      if (!v) return;
      f.value = v;
      while (d && d !== root) { if (d.tagName === 'DETAILS') d.open = true; d = d.parentNode; }
    });
  }
  function send(path, body, sent) {
    said.textContent = '';
    return fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (b) { if (!r.ok) { var why = new Error((b.errors || [b.message || b.error]).join(' ')); if (b.error !== 'demo_changed') throw why; opened = {}; last = ''; return load(true).then(function () { throw why; }); }
        if (b.flo_not_told) {
          said.textContent = (path === '/tell-flo' ? '' : 'This is saved, but ') + 'Flo could not be told now: ' + b.flo_not_told + ' Until she is, work behind this demo may not start. ';
          if (view.on_team) { var again = el('button', '', 'Tell Flo'); again.type = 'button'; again.addEventListener('click', function () { send('/tell-flo', {}); }); said.appendChild(again); }
        }
        if (path === '/sign-offs') delete opened[body.demo];
        (sent || []).forEach(function (f) { f.value = ''; }); last = ''; return load(true); }); })
      .catch(function (e) { said.textContent = e.message || 'That did not work. Try again in a moment.'; });
  }
  function form(box, key, title, label, button, go) {
    var d = el('details'), s = el('summary', '', title), f = el('form'), l = el('label', '', label), t = el('textarea'), b = el('button', '', button);
    t.rows = 3; t.maxLength = 2000; t.setAttribute('data-key', key); t.required = !/^words/.test(key); l.appendChild(t); f.appendChild(l); f.appendChild(b); d.appendChild(s); d.appendChild(f); box.appendChild(d);
    f.addEventListener('submit', function (ev) { ev.preventDefault(); go(t.value, [t]); });
    d.form = f; return d;
  }
  function delegate(box, demo) {
    var d = el('details'), f = el('form'), l = el('label', '', 'Who? A person, by the name they sign in with, or an agent: ' + view.agents.join(', ') + '.'), i = el('input'), b = el('button', '', 'Let them sign off');
    i.required = true; i.setAttribute('data-key', 'to ' + (demo || '')); l.appendChild(i); f.appendChild(l); f.appendChild(b); d.appendChild(el('summary', '', demo ? 'Let somebody else do this' : 'Let somebody else sign off every demo of this map')); d.appendChild(f); box.appendChild(d);
    f.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var name = i.value.trim(), agent = view.agents.indexOf(name.toLowerCase()) >= 0, to = { kind: agent ? 'agent' : 'person', id: agent ? name.toLowerCase() : name };
      send('/delegations', demo ? { demo: demo, to: to } : { to: to }, [i]);
    });
  }
  function delegated(box, demo) {
    (view.delegations || []).filter(function (d) { return (d.demo || '') === (demo || ''); }).forEach(function (d) {
      var p = el('p', '', who(d.to) + ' may sign ' + (demo ? 'this demo' : 'every demo of this map') + ' off for the team, says ' + d.by + '. '), b = el('button', '', 'End this');
      b.type = 'button'; b.addEventListener('click', function () { send('/delegations/' + encodeURIComponent(d.id) + '/end', {}); });
      p.appendChild(b); box.appendChild(p);
    });
  }
  function draw() {
    keep();
    root.textContent = '';
    root.appendChild(el('p', '', view.done + ' of ' + view.total + ' demos are done.'));
    view.demos.forEach(function (d) {
      var box = el('section', 'demo ' + d.state), signer = view.may_sign.indexOf(d.demo) >= 0;
      box.appendChild(el('h3', '', d.name));
      box.appendChild(el('p', 'state', NAMES[d.state] + (d.waiting_on ? ' on ' + d.waiting_on : '')));
      if (d.reason) box.appendChild(el('p', '', d.reason));
      if (d.signed_off) {
        box.appendChild(el('p', '', 'Signed off by ' + who(d.signed_off.by) + (d.signed_off.delegation ? ', for the team' : '') + (d.signed_off.signed_on ? ', on the earlier map ' + d.signed_off.signed_on : '') + ', ' + when(d.signed_off.at) + ': ' + d.signed_off.note));
        if (d.signed_off.link) { var a = el('a', '', 'What was seen'); a.href = d.signed_off.link; a.rel = 'noreferrer noopener'; box.appendChild(a); }
        if (view.on_team) form(box, 'back ' + d.demo, 'Take the sign-off back', 'Why?', 'Take it back', function (v, f) { send('/withdraw', { demo: d.demo, reason: v }, f); });
      }
      if (d.not_right && view.on_team) form(box, 'back ' + d.demo, 'Take that answer back', 'Why?', 'Take it back', function (v, f) { send('/withdraw', { demo: d.demo, reason: v }, f); });
      if (d.try_it) {
        if (/^https:/.test(d.try_it.address || '')) { var at = el('p', '', 'Try it here: '), to = el('a', '', d.try_it.address); to.href = d.try_it.address; to.target = '_blank'; to.rel = 'noreferrer noopener'; at.appendChild(to); box.appendChild(at); }
        if (d.try_it.steps.length) { var ul = el('ul'); d.try_it.steps.forEach(function (s) { ul.appendChild(el('li', '', s)); }); box.appendChild(ul); }
        if (signer) {
          // What was tried is what was on the page when it was opened, not what came since.
          if (!opened[d.demo]) opened[d.demo] = d.try_it.checked;
          else if (opened[d.demo] !== d.try_it.checked) box.appendChild(el('p', 'problem', 'This was worked on and checked again since you opened the page. Please try it once more.'));
          var link = el('input'), label = el('label', '', 'A link to a picture or recording, if there is one');
          var answer = function (right) { return { demo: d.demo, right: right, seen: drafts['seen ' + d.demo] || '', link: link.value.trim(), checked: opened[d.demo] }; };
          var seen = form(box, 'seen ' + d.demo, 'I tried it', 'What did you do and see?', 'Sign it off', function (v, f) { keep(); send('/sign-offs', answer(true), f.concat(link)); });
          var wrong = el('button', '', 'It is not right yet'); wrong.type = 'button';
          wrong.addEventListener('click', function () { keep(); send('/sign-offs', answer(false), [seen.form.querySelector('textarea'), link]); });
          seen.form.appendChild(wrong);
          link.type = 'url'; link.setAttribute('data-key', 'link ' + d.demo); label.appendChild(link); seen.form.insertBefore(label, seen.form.querySelector('button')); seen.open = true;
        }
      }
      if (view.on_team && d.interactive && d.state !== 'done') {
        delegated(box, d.demo); delegate(box, d.demo);
        form(box, 'words ' + d.demo, 'Say in your own words what has to be tried', 'What has to be tried? Save it empty to go back to the steps of the map.', 'Save', function (v, f) { send('/interaction', { demo: d.demo, text: v }, f); });
      }
      var stories = d.stories.map(function (s) { return (/#/.test(s.story) ? '' : '#') + s.story + ' ' + s.state.replace('_', ' '); }).join(', ');
      box.appendChild(el('p', 'quiet', (stories ? 'Stories: ' + stories + '. ' : 'No story is linked to it yet. ') + (d.since ? 'Since ' + when(d.since) + '.' : '')));
      root.appendChild(box);
    });
    if (view.on_team) {
      if (view.story_totals.length) totals(view.story_totals, view.costs_note);
      delegated(root, ''); delegate(root, '');
      if (view.left_behind.length) {
        root.appendChild(el('p', '', 'These stories are for a demo of an earlier map that is different now. Work that runs ends its round, and nothing else starts for them until they name a demo of this map:'));
        var old = el('ul'); view.left_behind.forEach(function (s) { old.appendChild(el('li', '', s.story + ' (' + s.state.replace('_', ' ') + '): ' + s.reason + '.')); }); root.appendChild(old);
      }
      if (view.not_on_a_map.length) root.appendChild(el('p', 'quiet', 'Not on a map: ' + view.not_on_a_map.map(function (s) { return s.story + ' (' + s.state + ')'; }).join(', ') + '.'));
    }
    restore();
  }
  function load(now) {
    return fetch(url, { headers: { accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error(r.status === 401 ? 'Your sign-in has ended. Sign in again.' : 'The states could not be read. Trying again.');
      return r.text();
    }).then(function (t) {
      var wait = t !== last && !now && typing();
      document.getElementById('fresh').textContent = wait ? 'Something changed. It shows when you leave the field you are in.' : 'Up to date as of ' + new Date().toLocaleTimeString() + '.';
      if (t === last || wait) return;
      last = t; view = JSON.parse(t);
      if (view.map !== map) {
        // The team approved a changed map while this page was open: it goes on with that one.
        said.textContent = 'The team approved a changed map after ' + map + '. This page now shows ' + view.map + '. ' + said.textContent;
        map = view.map; url = base + encodeURIComponent(map);
        history.replaceState(null, '', url.replace('/api/', '/ui/'));
        var link = document.getElementById('map'); if (link) link.href = link.href.replace(/[^/]+$/, encodeURIComponent(map));
      }
      draw();
    }).catch(function (e) { document.getElementById('fresh').textContent = e.message; });
  }
  load(true);
  setInterval(function () { if (!document.hidden) load(false); }, ${EVERY_MS});
  root.addEventListener('focusout', function () { setTimeout(function () { if (!typing()) load(false); }, 200); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) load(false); });
})();
`;

export function progressPage(opts: { productId: string; productName: string; mapId: string; title: string; onTeam: boolean; /** Where the product runs. */ url?: string }): string {
  const product = encodeURIComponent(opts.productId), map = encodeURIComponent(opts.mapId);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(opts.title)} · ${escapeHtml(opts.productName)}</title>
  <style>${CSS}</style>
</head>
<body>
  ${opts.onTeam ? `<p><a id="map" href="/ui/products/${product}/maps/${map}">The map</a> · <a href="/ui/products/${product}/maps">All maps</a></p>` : ''}
  <h1>${escapeHtml(opts.title)}</h1>
  ${opts.url ? `<p><a id="running" href="${escapeHtml(opts.url)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(opts.productName)}</a></p>` : ''}
  <p id="fresh" class="quiet" role="status">Reading the states.</p>
  <p id="said" class="problem" role="alert"></p>
  <div id="demos" data-base="/api/demos/${product}/" data-map="${escapeHtml(opts.mapId)}"></div>
  <script>${SCRIPT}</script>
</body>
</html>
`;
}

/** "5 of 9 demos done, 2 waiting", for the maps list and the map's own page. */
export function progressLine(p: MapProgress): string {
  const waiting = p.demos.filter((d) => d.state === 'waiting').length;
  const ready = p.demos.filter((d) => d.try_it).length;
  return `${p.done} of ${p.total} demos done${waiting ? `, ${waiting} waiting` : ''}${ready ? ` (${ready} ready for your team to try)` : ''}`;
}

/** `shown`: the map whose page it is, which may be an earlier one of the epic. */
export function progressPanel(productId: string, p: MapProgress, shown = p.map): string {
  return `<section id="map-progress" class="map-panel" style="${PANEL_STYLE}">` +
    `${shown === p.map ? '' : `The team approved a changed map after this one, ${escapeHtml(p.map)}, and that one counts now: `}${escapeHtml(progressLine(p))}. <a href="/ui/demos/${encodeURIComponent(productId)}/${encodeURIComponent(p.map)}">See each demo, and sign one off</a></section>`;
}
