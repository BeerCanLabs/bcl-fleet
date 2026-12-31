// The pages where a person lets their own AI act for them, sees it and ends it, and the line that says so on every page
// (docs/portal-sign-in.md, "Your AI signs in as you").

import { AI_PAGE_PATH, type AiAccess, type AskedView } from '../ai-access.ts';
import { AiRecords, type AiApproval } from '../ai-records.ts';
import { escapeHtml } from './html.ts';
import { shell } from './intake.ts';

/** Shows each time in the person's own time zone. Without it the page says UTC. */
export const LOCAL_TIME_SCRIPT = `
for (const t of document.querySelectorAll('time[data-local]')) {
  const d = new Date(t.dateTime), day = d.toDateString() !== new Date().toDateString();
  t.textContent = d.toLocaleString([], Object.assign({ hour: 'numeric', minute: '2-digit' }, day ? { month: 'short', day: 'numeric' } : {}));
}`;

const time = (at: number | string): string => {
  const iso = new Date(at).toISOString();
  return `<time data-local datetime="${iso}">${iso.slice(11, 16)} UTC</time>`;
};
const script = `<script>${LOCAL_TIME_SCRIPT}</script>`;

/** The line on every page while an AI acts for the person. `back` is where they are now. */
export function actsForYouLine(list: readonly AiAccess[], back: string): string {
  if (!list.length) return '';
  const until = time(Math.max(...list.map((a) => a.endsAt)));
  const who = list.length === 1 ? 'An AI agent acts' : `${list.length} AI agents act`;
  return `<div class="acts-for-you" role="status" style="display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;margin:0;padding:.55rem 1rem;background:#12344a;color:#fff;border-bottom:1px solid #2b6f8f;font:15px/1.4 system-ui,sans-serif">`
    + `<span>${who} for you until ${until}</span>`
    + `<form method="post" action="${AI_PAGE_PATH}/end" style="display:inline;margin:0"><input type="hidden" name="back" value="${escapeHtml(back)}">`
    + '<button type="submit" style="margin:0;padding:3px 12px;font:inherit;font-weight:600;border:1px solid #7ff0de;border-radius:8px;background:transparent;color:#7ff0de;cursor:pointer">End now</button></form>'
    + `<a href="${AI_PAGE_PATH}" style="color:#7ff0de">See more</a></div>${script}`;
}

/** Puts that line below a page's header, or at its top when it has none, such as a map. */
export function withActsForYou(page: string, line: string): string {
  if (!line) return page;
  // On a map page only the portal's own parts get the base path in their addresses.
  const part = page.includes('<!--portal-->') ? `<!--portal-->${line}<!--/portal-->` : line;
  const header = page.indexOf('</header>');
  const body = header >= 0 ? null : /<body\b[^>]*>/.exec(page);
  const at = header >= 0 ? header + 9 : body ? body.index + body[0].length : -1;
  return at < 0 ? page : page.slice(0, at) + part + page.slice(at);
}

interface Person { company: string; principal: string; isAdmin: boolean }

export function askPage(o: Person & { asked: AskedView; endsAt: number }): string {
  const { asked } = o;
  return shell({
    title: 'Let an AI act for you', company: o.company, principal: o.principal, isAdmin: o.isAdmin,
    body: `<h1>An AI asks to act for you</h1>
    <div class="card">
      <h2>Did you just ask your AI to sign in?</h2>
      <p style="font:700 34px/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:3px;color:#fff;margin:.2rem 0 .8rem" data-code>${escapeHtml(asked.code)}</p>
      <p>Approve only when you yourself asked your AI just now, and it showed you this code itself. If somebody sent you the code, press Refuse: their AI would act as you.</p>
      <p class="meta">It calls itself <b>&ldquo;${escapeHtml(asked.name)}&rdquo;</b>, a name the portal can&rsquo;t check. It asked at ${time(asked.askedAt)}. The code works until ${time(asked.until)}.</p>
    </div>
    <div class="card">
      <h2>What you allow</h2>
      <p>Until ${time(o.endsAt)} it acts as <b>${escapeHtml(o.principal)}</b>:</p>
      <ul>
        <li>It sees and does in this portal what you can${o.isAdmin ? '. You are a fleet admin, so that includes fleet setup' : ''}.</li>
        <li>It gives an approval in your name only after you told it to. The portal records what you told it, and when.</li>
        <li>It can&rsquo;t create or install a GitHub App, sign in to GitHub or let in another AI. You do those yourself.</li>
        <li>It gets no password and no key of yours.</li>
      </ul>
      <p>You can end this at any time in the portal. It also ends when you sign out of this portal, in any browser.</p>
      <form method="post" action="${AI_PAGE_PATH}/decide">
        <input type="hidden" name="code" value="${escapeHtml(asked.code)}">
        <input type="hidden" name="proof" value="${escapeHtml(asked.proof)}">
        <button type="submit" name="decision" value="approve">Approve</button>
        <button type="submit" name="decision" value="refuse" style="margin-left:.6rem">Refuse</button>
      </form>
    </div>${script}`,
  });
}

export function yourAiPage(o: Person & { list: readonly AiAccess[]; approvals: readonly AiApproval[]; said?: { ok: boolean; text: string } }): string {
  const said = o.said ? `<p class="${o.said.ok ? 'sub' : 'alert'}" role="${o.said.ok ? 'status' : 'alert'}">${escapeHtml(o.said.text)}</p>` : '';
  const now = o.list.length
    ? `<ul class="products">${o.list.map((a) => `<li><b>&ldquo;${escapeHtml(a.name)}&rdquo;</b> acts for you since ${time(a.startedAt)}, until ${time(a.endsAt)}
      <form method="post" action="${AI_PAGE_PATH}/end" style="display:inline"><input type="hidden" name="id" value="${escapeHtml(a.id)}"><input type="hidden" name="back" value="${AI_PAGE_PATH}"><button class="secondary" type="submit" style="margin:0 0 0 .8rem">End now</button></form></li>`).join('')}</ul>`
    : '<p>No AI acts for you now.</p>';
  const told = o.approvals.length
    ? `<ul class="products">${o.approvals.map((e) => `<li>${time(e.at)}: <b>${escapeHtml(e.what ?? e.call)}</b><br>${AiRecords.outcome(e)}<br><span class="who">&ldquo;${escapeHtml(e.ai)}&rdquo; says you told it: &ldquo;${escapeHtml(e.told)}&rdquo;</span></li>`).join('')}</ul>`
    : '<p>Nothing yet.</p>';
  return shell({
    title: 'Your AI', company: o.company, principal: o.principal, isAdmin: o.isAdmin,
    body: `<h1>Your AI</h1>${said}
    <div class="card"><h2>Who acts for you</h2>${now}</div>
    <div class="card"><h2>Let your AI act for you</h2>
      <p>Ask your AI to sign in to this portal. It shows you a code. Type it here.</p>
      <p><b>Type a code only when you yourself just asked your AI.</b> If somebody sent you a code or the link to this page, don&rsquo;t: their AI would act as you.</p>
      <form method="post" action="${AI_PAGE_PATH}"><label>Code <input name="code" required maxlength="12" autocomplete="off" placeholder="ABCD-2345"></label><button type="submit" style="margin-top:0">Continue</button></form>
    </div>
    <div class="card"><h2>What your AI did because you told it to</h2>${told}</div>${script}`,
  });
}
