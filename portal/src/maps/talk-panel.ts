// The talk with Archie on a draft map's page (docs/archie-intent-map.md, section 12): ask why the map is as it is, or have it
// changed. The answer comes to the page by itself. Added by the portal after the map is rendered, like its other panels.

import type { TalkView } from '../intake/map-talk.ts';
import { TALK_MESSAGE_LIMIT } from '../intake/map-talk.ts';
import { PANEL_STYLE } from './go-panel.ts';
import { escapeHtml } from '../ui/html.ts';

const CSS = `
#archie-talk h2 { margin: 0 0 4px; font-size: 16px; }
#archie-talk .talk-hint { margin: 0 0 8px; color: var(--text-muted, #57534e); font-size: 13px; }
#talk-log { max-height: 320px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; }
#talk-log .talk-msg { max-width: min(640px, 88%); padding: 8px 12px; border: 1px solid var(--border, #d6d3d1); border-radius: 12px; overflow-wrap: anywhere; white-space: pre-wrap; }
#talk-log .talk-person { align-self: flex-end; background: var(--surface-subtle, #f5f5f4); }
#talk-log .talk-who { display: block; font-size: 12px; font-weight: 700; color: var(--text-muted, #57534e); }
#talk-log .talk-came { display: block; margin-top: 4px; color: var(--text-muted, #57534e); }
#talk-note { margin: 8px 0 0; }
#archie-talk[data-step="failed"] #talk-note { color: #b91c1c; }
#talk-form { display: flex; gap: 8px; align-items: flex-end; margin: 10px 0 0; }
#talk-form label { flex: 1; min-width: 0; font-size: 13px; }
#talk-form textarea { display: block; box-sizing: border-box; width: 100%; min-height: 44px; margin-top: 4px; padding: 8px; font: inherit; font-size: 16px; color: inherit; background: var(--surface, #fff); border: 1px solid var(--border, #d6d3d1); border-radius: 8px; }
#talk-retry { margin-top: 8px; }
#archie-talk [hidden] { display: none; }
@media (prefers-color-scheme: dark) { #archie-talk[data-step="failed"] #talk-note { color: #fca5a5; } }
`;

export const TALK_SCRIPT = `
(function () {
  var box = document.getElementById('archie-talk');
  if (!box) return;
  var url = box.getAttribute('data-talk-url');
  var mine = Number(box.getAttribute('data-revision'));
  var log = document.getElementById('talk-log'), note = document.getElementById('talk-note'), form = document.getElementById('talk-form');
  var text = document.getElementById('talk-text'), retry = document.getElementById('talk-retry'), busy = false, tries = 0, timer = 0, shown = '', last = '';
  // Somebody else on the team may write here too, so the page looks now and then. What is on it stays while nothing changed.
  function later() { clearTimeout(timer); timer = setTimeout(read, 30000); }
  function show(view) {
    last = JSON.stringify(view);
    box.setAttribute('data-step', view.step);
    var now = JSON.stringify(view.messages);
    if (now !== shown) {
      shown = now;
      log.textContent = '';
      view.messages.forEach(function (m) {
        var line = document.createElement('div');
        line.className = 'talk-msg talk-' + m.from;
        var who = document.createElement('span');
        who.className = 'talk-who';
        who.textContent = m.from === 'archie' ? 'Archie' : m.who || '';
        line.appendChild(who);
        line.appendChild(document.createTextNode(m.text));
        if (m.revision) {
          line.appendChild(document.createElement('br'));
          var link = document.createElement('a');
          link.href = m.href;
          link.textContent = m.revision > mine ? 'Open the new map, revision ' + m.revision : 'Revision ' + m.revision;
          line.appendChild(link);
        }
        if (m.outcome) {
          var came = document.createElement('small');
          came.className = 'talk-came';
          came.textContent = m.outcome;
          line.appendChild(came);
        }
        log.appendChild(line);
      });
      log.scrollTop = log.scrollHeight;
    }
    note.hidden = !view.note;
    note.textContent = view.note || '';
    form.hidden = view.actions.indexOf('say') < 0;
    retry.hidden = view.actions.indexOf('retry') < 0;
    clearTimeout(timer);
    if (view.step !== 'archie') { tries = 0; if (view.step !== 'closed') later(); return; }
    tries += 1;
    timer = setTimeout(read, tries < 60 ? 3000 : 15000);
  }
  function problem(out) { note.hidden = false; note.textContent = (out && out.errors || ['The portal did not answer. Try again.']).join(' '); }
  function read() {
    fetch(url, { credentials: 'same-origin' }).then(function (res) {
      if (res.status === 401) { problem({ errors: ['Your sign-in has expired. Reload this page and sign in again. Your messages are kept.'] }); return; }
      return res.json().then(function (out) { if (!res.ok) problem(out); else if (JSON.stringify(out) === last && out.step !== 'archie') later(); else show(out); });
    }).catch(function () { timer = setTimeout(read, 15000); });
  }
  function post(body, done) {
    if (busy) return;
    busy = true;
    note.hidden = false;
    note.textContent = 'Sending your message to Archie.';
    fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (res) {
        return res.json().then(function (out) {
          busy = false;
          if (res.ok) { done(); show(out); return; }
          if (out.talk) show(out.talk);
          problem(out);
        });
      })
      .catch(function () { busy = false; problem(); });
  }
  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (text.value.trim()) post({ action: 'say', message: text.value }, function () { text.value = ''; });
  });
  text.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); form.requestSubmit(); }
  });
  retry.addEventListener('click', function () { post({ action: 'retry' }, function () {}); });
  show(JSON.parse(document.getElementById('talk-view').textContent));
})();
`;

export function talkPanel(view: TalkView): string {
  const url = `/api/products/${encodeURIComponent(view.productId)}/maps/${encodeURIComponent(view.mapId)}/talk`;
  return `<!--portal--><style>${CSS}</style><section id="archie-talk" class="map-panel" style="${PANEL_STYLE}" data-talk-url="${escapeHtml(url)}" data-revision="${view.revision}" data-step="${view.step}">` +
    '<h2>Talk to Archie</h2><p class="talk-hint">Ask him about this map, for example why a step is separate, or tell him what to change. A change becomes a new revision of this draft.</p>' +
    '<div id="talk-log" role="log" aria-live="polite" aria-label="Talk with Archie"></div><p id="talk-note" role="status" hidden></p><button type="button" id="talk-retry" hidden>Try again</button>' +
    `<form id="talk-form" hidden><label>Your message<textarea id="talk-text" rows="1" maxlength="${TALK_MESSAGE_LIMIT}" required></textarea></label><button type="submit">Send</button></form>` +
    `<script type="application/json" id="talk-view">${JSON.stringify(view).replace(/</g, '\\u003c')}</script><script>${TALK_SCRIPT}</script></section><!--/portal-->`;
}
