// Flo's panel on a locked epic map (docs/flow-handoff.md, #105): "Tell Flo to go" until a person has pressed it once, and from
// then on what is going on, for whom it waits, and what the portal does next by itself.
// Added by the portal after the map page is rendered, so the shared map renderer stays unchanged.

import { putIn } from '../base-path.ts';
import { heldUpText, isHeldUp } from '../fleet/run-watch.ts';
import type { Missed } from '../fleet/missed-runs.ts';
import { triesAgain, type Standing, type StepNote } from '../fleet/lost-work.ts';
import type { Awaited } from '../stories/flow-turns.ts';
import { escapeHtml } from '../ui/html.ts';
import type { MapLock } from './lock.ts';

/** How the portal's panels on a map page look; the colors come from the map where it has them. */
export const PANEL_STYLE = 'max-width:1440px;margin:0 auto 14px;padding:12px 20px;border:1px solid var(--border,#d6d3d1);border-radius:12px;background:var(--surface,#fff);font-size:14px;line-height:1.5';
/** Where the panels go on a page that says so; otherwise they go at the top of the page body. */
export const PANELS_HERE = '<!--portal-panels-->';

/** Says that the approval is done, and whose it was, to someone who looks for a button to approve with. */
function approvedLine(lock: MapLock): string {
  const at = new Date(lock.lockedAt);
  const when = Number.isNaN(at.getTime()) ? '' : ` on <time datetime="${at.toISOString()}">${at.toISOString().slice(0, 16).replace('T', ' ')} UTC</time>`;
  return `<p id="flow-go-approved"><strong>This map is approved.</strong>${lock.approvedBy ? ` ${escapeHtml(lock.approvedBy)} approved revision ${lock.revision}${lock.throughAi ? ` through their AI, &ldquo;${escapeHtml(lock.throughAi)}&rdquo;,` : ''}${when}.` : ''} Nobody has to approve it again.</p>`;
}

/** A time to come. One that is over, or nearly, is only waited for until the next check. */
const soon = (at: string, now: number): string => (Date.parse(at) > now + 60_000 ? `at ${when(at)}` : 'within minutes');
const when = (at: string): string => `<time datetime="${escapeHtml(at)}">${escapeHtml(at.slice(0, 16).replace('T', ' '))} UTC</time>`;

/** The map stands still whatever Flo does: why, and who changes that. */
export interface MapBlockedView { blocked: string }
/** What goes on with a map for which a person told Flo to go (docs/flow-handoff.md, "Lost wakes"). */
export interface MapWatchView {
  standing: Standing;
  /** The portal can start Flo by itself. */
  wakes: boolean;
  /** The factory has refused for so long that it has to be set up again. */
  broken?: boolean;
  /** The portal's clock. */
  now?: number;
  /** Where GitHub is, for the address of an issue or pull request. */
  github?: string;
}

/** What each agent is woken for, by the step of Flo's tool: as something to do, as it is being done, and what comes after it. */
const WORK: ReadonlyArray<[step: RegExp, todo: string, doing: string, next: string]> = [
  [/^epic_missing/, 'save the epic', 'is saving the epic', 'the map goes into the repo'],
  [/^epic_(text|sent_back)/, 'correct the epic', 'is correcting the epic', 'the stories'],
  [/^epic_review/, 'review the epic', 'is reviewing the epic', 'building the stories'],
  [/^stories_missing/, 'write the stories', 'is writing the stories', 'a review of the epic'],
  [/^stories_/, 'correct the stories', 'is correcting the stories', 'building the stories'],
  [/^map_review/, 'review the map', 'is reviewing the map', 'the stories'],
  [/^map_/, 'look at the checks of the map', 'is looking at the checks of the map', 'the stories'],
  [/^repair_review/, 'review the repair of the checks', 'is reviewing the repair of the checks', 'the map goes into the repo'],
  [/^cloud_setup/, 'make the place to deploy to', 'is making the place to deploy to', 'the first deploy'],
  [/^story_review/, 'review a story', 'is reviewing a story', 'it is merged and deployed'],
  [/^story_deploy/, 'deploy a story', 'is deploying a story', 'Tessa tests it'],
  [/^story_test/, 'test a story', 'is testing a story', 'the next stories'],
];
const workOf = (w: Awaited): [string, string, string] => {
  const story = /^cody_story:(\d+)/.exec(w.ref)?.[1];
  if (story) return [`build story #${story}`, `is building story #${story}`, 'a review of it'];
  const known = WORK.find(([step]) => step.test(w.ref));
  return known ? [known[1], known[2], known[3]] : ['do the next part', 'is at work', ''];
};
const named = (role: string): string => escapeHtml(role.charAt(0).toUpperCase() + role.slice(1));

/** What holds up an agent's run in the factory, and who can change it. */
const HELD: Record<string, string> = {
  BLOCKED_BUDGET_EXCEEDED: 'has no budget left in the factory, so the run waits. A factory admin can raise it.',
  BLOCKED_FOR_HUMAN: 'waits in the factory for a person to answer. Somebody who may answer there opens the run.',
  BLOCKED_UNHEALTHY: 'cannot work, because the factory calls the agent unhealthy. A factory admin can see why.',
};

const ON = ' The work then goes on by itself.';
const HELD_LINE = (who: string, why: string): string => `<p id="flow-held"><strong>${who}</strong> ${escapeHtml(why)}${ON}</p>`;

function workLine(w: Awaited): string {
  const [todo, doing] = workOf(w), who = named(w.agent);
  if (w.state && HELD[w.state]) return HELD_LINE(who, HELD[w.state]!);
  const works = w.seen && w.state !== 'QUEUED' && w.state !== 'STARTING';
  return works ? `<p>${who} ${doing} (since ${when(w.at)}).</p>` : `<p>Flo asked ${who} to ${todo} (at ${when(w.at)}).</p>`;
}

/** Why Flo has to be started, when something came to nothing. */
function missedLine({ kind, at, state, asked }: Missed, failure: string): string {
  if (kind === 'later') return `The factory could not start Flo at ${when(at)}${failure ? `: ${escapeHtml(failure)}` : '.'}`;
  if (kind === 'silent') return `Flo was started at ${when(at)}, and nothing was heard of her since.`;
  if (kind === 'unsaid') return `Cody's run ended at ${when(at)}, and Flo was not told.`;
  if (state === 'LOST') return 'The factory no longer knows Flo\'s last run.';
  if (state) return `Flo's last run ${state === 'FAILED' ? 'failed' : 'ran out of time'} at ${when(at)}${failure ? ` (${escapeHtml(failure.replace(/\.$/, ''))})` : ''}.`;
  return `Flo's last run ended at ${when(at)}, before ${asked ? 'her tool had found' : 'she had taken'} the next step.`;
}

/** What she says she does by herself, which is not so on a map that rests. */
const BY_HERSELF = /\s*(?:After that Flo goes on|She looks once a day by herself[^.]*|From then on, and to have her look at once[^.]*)(?:\.|$)/gi;

/** What Flo said, with the address of what it is about. */
function saidBy(said: StepNote, github = 'https://github.com', rests = false): string {
  const [repo, n] = (said.on ?? '').split('#');
  return `${escapeHtml(rests ? said.why.replace(BY_HERSELF, '').trim() : said.why)}${n ? ` <a href="${escapeHtml(`${github}/${repo}/issues/${n}`)}">Open #${n} on GitHub</a>` : ''}`;
}

/** Where a person writes to Flo. It is no start of its own: it says that what waited for them is settled. */
const writeBox = (action: string, hint: string): string => `<form method="post" action="${action}/write-to-flo" id="flow-write"><label>Write to Flo<textarea name="message" rows="2" maxlength="2000" required placeholder="${escapeHtml(hint)}"></textarea></label><button type="submit">Send</button></form>`;

/** What is going on now, in the place where the button was. */
function nowLines(view: MapWatchView, flow: MapLock['flow'], action: string): string[] {
  const s = view.standing, { said, refused, missed, asked, next } = s, lines: string[] = [], now = view.now ?? Date.now();
  if (s.state === 'finished') return ['<p id="flow-now"><strong>Everything on this map is built.</strong></p>'];
  // Without the right to start her it says so once, and names no time.
  const starts = view.wakes && next ? ` The portal starts her ${missed?.kind === 'later' ? '' : 'again '}by itself ${soon(next, now)}.` : '';
  const person = said?.do === 'tell_team' && !triesAgain(said.step);
  const write = (hint: string) => { if (view.wakes) lines.push(writeBox(action, hint)); };
  if (s.state === 'stopped') {
    const { who, at, by } = s.stopped!, name = who === 'flow' ? 'Flo' : named(who);
    lines.push(`<p id="flow-stopped"><strong>${by ? escapeHtml(by) : 'Somebody'} stopped ${name}'s run in the factory</strong>, ${when(at)}, so the portal starts nobody for this map.</p>`);
    lines.push('<p>The work goes on when someone on the team writes to Flo here.</p>');
    write('For example: go on.');
  } else if (s.state === 'resting') {
    lines.push(`<p id="flow-rests"><strong>This map rests</strong> since ${when(s.restsSince!)}. Nothing on it has come further since ${when(s.since)} and nobody on the team did anything for it, so Flo is not started for it any more.</p>`);
    if (said) lines.push(`<p>The last thing Flo said: ${saidBy(said, view.github, true)}</p>`);
    lines.push('<p>If it is still wanted, write to Flo here. If its epic is closed on GitHub, open it again first. The work then goes on.</p>');
    write('What has changed, or: go on.');
  } else if (s.state === 'person') {
    lines.push(said && person
      ? `<p id="flow-waits"><strong>This waits for a person</strong>, since ${when(s.since)}. Flo said: ${saidBy(said, view.github)}</p>`
      : `<p id="flow-waits"><strong>This waits for a person</strong>, since ${when(s.since)}. The demos on this page say for whom and what to do.</p>`);
    lines.push(`<p>An answer on a demo is seen here at once. For anything done elsewhere, such as on GitHub, write to Flo here and she goes on at once.${view.wakes && next ? ` By herself she looks ${soon(next, now)}.` : ''}</p>`);
    write('What is done now.');
  } else {
    const waits = s.waits ?? [];
    lines.push(`<p id="flow-now"><strong>${s.active ? 'Work is going on.' : waits.length ? 'Flo waits for an agent.' : 'Nobody is at work right now.'}</strong></p>`);
    if (s.flo) lines.push(isHeldUp(flow) ? HELD_LINE('Flo:', heldUpText(flow, 'Flo')) : '<p>Flo is looking at what comes next.</p>');
    lines.push(...waits.map(workLine));
    if (said?.do === 'tell_team') {
      lines.push(person ? `<p id="flow-waits"><strong>One part waits for a person</strong>, since ${when(said.at)}. Flo said: ${saidBy(said, view.github)} The rest goes on meanwhile.</p>`
        : `<p id="flow-tries"><strong>An agent did not manage this yet.</strong> Flo said: ${saidBy(said, view.github)}</p>`);
    }
    if (missed && !asked) lines.push(`<p id="flow-missed">${missedLine(missed, flow.failure ?? '')}${refused ? '' : starts}</p>`);
    else if (!s.flo && !refused && !asked && starts) lines.push(`<p id="flow-next">${waits.length ? `When nothing comes of it, the portal has Flo look again ${soon(next!, now)}.` : `Flo looks at what comes next ${soon(next!, now)}.`}</p>`);
    if (s.did) lines.push(`<p id="flow-last">Last: Flo ${escapeHtml(s.did.what)} (${when(s.did.at)}).</p>`);
    const after = waits.map((w) => workOf(w)[2]).find(Boolean);
    if (after) lines.push(`<p id="flow-after">Next: ${after}.</p>`);
    if (person) write('What is done now.');
  }
  if (asked) lines.push(`<p id="flow-asked">The portal is starting Flo since ${when(asked.at)}. The factory has not answered yet, and the portal goes on asking.</p>`);
  if (refused && !view.broken) lines.push(`<p id="flow-refused"><strong>The portal could not start Flo</strong> at ${when(refused.at)}: ${escapeHtml(refused.why)}.${view.wakes && next ? ` It tries again ${soon(next, now)}, and the work then goes on.` : ''}</p>`);
  if (!view.wakes) {
    lines.push(`<p id="flow-cannot"><strong>The portal cannot start Flo by itself${view.broken ? ' any more' : ' yet'}.</strong> ${view.broken ? 'The factory has not accepted its calls for over an hour. ' : ''}A fleet admin lets it, once, in <a href="/ui/setup">fleet setup</a> under "Lost work is picked up by itself". Until then the work stops when an agent's run is lost; after that it goes on by itself.</p>`);
  }
  return lines;
}

/** Why the work on a map is stopped now and who acts, in plain text, for the product's page. Empty while it goes on. */
export function stopOf(view: MapWatchView | MapBlockedView | null, run?: MapLock['flow']): string {
  if (!view) return '';
  if ('blocked' in view) return view.blocked;
  const { state, stopped, restsSince, said, waits, flo, active, missed } = view.standing;
  const name = (role: string) => role === 'flow' ? 'Flo' : role.charAt(0).toUpperCase() + role.slice(1);
  if (state === 'stopped') return `${stopped!.by ?? 'Somebody'} stopped ${name(stopped!.who)}'s run in the factory. Someone on the team writes to Flo on the map's page, and the work then goes on.`;
  if (state === 'resting') return `This map rests since ${when(restsSince!)}, so Flo is not started for it any more. If it is still wanted, someone on the team writes to Flo on the map's page.`;
  if (state === 'person') return `This waits for a person. ${said?.do === 'tell_team' && !triesAgain(said.step) ? `Flo said: ${said.why}` : 'The demos on the map\'s page say for whom and what to do.'}`;
  if (state !== 'moving') return '';
  if (flo && run && isHeldUp(run)) return `Flo: ${heldUpText(run, 'Flo')}`;
  const held = !flo && waits?.length && waits.every((w) => w.state && HELD[w.state]) ? waits[0]! : undefined;
  if (held) return `${name(held.agent)} ${HELD[held.state!]}`;
  return !view.wakes && !active && missed ? 'The portal cannot start Flo by itself. A fleet admin lets it, once, in fleet setup under "Lost work is picked up by itself".' : '';
}

export function goPanel(opts: {
  productId: string;
  mapId: string;
  lock: MapLock;
  canGo: boolean;
  /** Why Flo cannot be told to go yet. */
  notYet?: string;
  factoryRunner: boolean;
  /** A person told Flo to go on this map, and it counts. That is done once. */
  told: boolean;
  /** Null: Flo does not run in the factory, or this map does not count now. */
  watch?: MapWatchView | MapBlockedView | null;
}): string {
  const { flow } = opts.lock, lines = [approvedLine(opts.lock)];
  const map = `/api/products/${encodeURIComponent(opts.productId)}/maps/${encodeURIComponent(opts.mapId)}`, action = `${map}/go`;
  const run = `<p id="flow-go-status">${escapeHtml(flow.progress)}${flow.runId ? ` Run id: <code>${escapeHtml(flow.runId)}</code>.` : ''}</p>`;
  const failure = flow.failure ? `<p class="flow-go-failure" style="color:#b91c1c">${escapeHtml(flow.failure)}</p>` : '';
  const notYet = opts.notYet ? `<p id="flow-go-not-yet"><strong>Flo cannot ${opts.told ? 'go on' : 'be told to go'} yet.</strong> ${escapeHtml(opts.notYet)} <a href="/ui/products/${encodeURIComponent(opts.productId)}">Open the product</a></p>` : '';
  if (opts.told) {
    if (opts.watch) lines.push(...('blocked' in opts.watch ? [`<p id="flow-blocked"><strong>${escapeHtml(opts.watch.blocked)}</strong></p>`] : nowLines(opts.watch, flow, map)));
    if (flow.runId) lines.push(run, flow.result ? `<p>${escapeHtml(flow.result)}</p>` : '');
    if (!opts.watch) lines.push(failure, notYet);
  } else {
    lines.push(flow.state === 'failed' || flow.state === 'unknown' ? run + failure : '<p id="flow-go-status">Flo has not been started for this map yet.</p>');
    lines.push(notYet || (opts.canGo ? `<form method="post" action="${action}"><button type="submit" id="flow-go">Tell Flo to go</button></form>`
      : '<p class="hint">A team member whose role holds decision authority tells Flo to go.</p>'));
  }
  const where = opts.factoryRunner
    ? 'Flo runs in the factory.'
    : 'No factory is configured: Flo is a local stand-in for development.';
  return `<section id="flow-go-panel" class="map-panel" style="${PANEL_STYLE}">` +
    `<h2 style="margin:0 0 8px;font-size:16px">Flo</h2>${lines.join('')}<p style="color:#57534e;font-size:13px">${where}</p></section>`;
}

/** Put the panel on the page, above what is there. */
export function withGoPanel(page: string, panel: string): string {
  const here = page.indexOf(PANELS_HERE);
  const body = /<body[^>]*>/i.exec(page);
  return putIn(page, here >= 0 ? here + PANELS_HERE.length : body ? body.index + body[0].length : 0, panel);
}
