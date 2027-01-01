// The owner's "Tell Flo to go" panel on a locked epic map (docs/flow-handoff.md, #105).
// Added by the portal after the map page is rendered, so the shared map renderer stays unchanged.

import { putIn } from '../base-path.ts';
import { endedWithoutWork, mayStartAgain } from '../fleet/run-watch.ts';
import type { Missed } from '../fleet/missed-runs.ts';
import { isLive, MOST_WAKES, type Standing } from '../fleet/lost-work.ts';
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

/** Nothing goes on by itself, or not surely: a person may tell Flo to go. */
export const standsStill = ({ standing: s, wakes }: MapWatchView): boolean =>
  s.state === 'stopped' || s.state === 'old' || s.said?.do === 'tell_team' || Boolean(s.asked?.long) || Boolean(s.missed && !wakes) || (s.still && (s.state === 'person' || !wakes || Boolean(s.refused)));

const when = (at: string): string => `<time datetime="${escapeHtml(at)}">${escapeHtml(at.slice(0, 16).replace('T', ' '))} UTC</time>`;

/** What the portal does by itself about a map whose work stands still (docs/flow-handoff.md, "Lost wakes"). */
export interface MapWatchView {
  standing: Standing;
  /** The portal can wake Flo by itself. */
  wakes: boolean;
  /** It has a token to read runs with. */
  seesRuns: boolean;
  /** The factory has refused for so long that it has to be set up again. */
  broken?: boolean;
}

const GO = 'Press Tell Flo to go: she looks at what is there and takes the next step from it.';

/** What a go is told while the factory has not said whether it started her. */
export const STARTING = 'Flo is being started. Look again in a moment.';

/** How Flo's run ended that took no step. */
function missedHow({ at, state, asked }: Missed): string {
  if (state) return `${state === 'FAILED' ? 'failed' : 'ran out of time'} at ${when(at)}, before she had found the next step.`;
  return asked ? `ended at ${when(at)}, before her tool had found the next step.` : `ended at ${when(at)} without looking at this map. Her model probably gave no answer.`;
}

function standingLines(view: MapWatchView): string[] {
  const s = view.standing, { refused, asked } = s;
  if (s.state === 'finished') return [];
  const lines: string[] = [];
  const said = s.said ? ` Flo last said: ${escapeHtml(s.said.why)}` : '';
  if (s.said?.do === 'tell_team' && s.state !== 'stopped' && s.state !== 'old') {
    lines.push(`<p id="flow-waits"><strong>This waits for a person</strong>, since ${when(s.since)}. Flo said: ${escapeHtml(s.said.why)}${s.state === 'person' ? '' : ' Another story is being built meanwhile.'} When it is done, press Tell Flo to go.</p>`);
  } else if (s.state === 'stopped') {
    lines.push(`<p id="flow-stopped"><strong>The work on this map stands still.</strong> Nothing has moved since ${when(s.since)}. The portal woke Flo ${s.wakes} times and nothing moved, so it stopped.${said}</p>`
      + '<p>What you can do: look at the last runs of Flo and the other agents in the factory, and put right what ended them. Then press Tell Flo to go: she takes the next step from what is there.</p>');
  } else if (s.state === 'old' || (s.still && standsStill(view) && !asked)) {
    const why = s.state === 'person' ? 'What is left waits for a person; the demos above say for whom. When that is done and the work does not go on, press Tell Flo to go.'
      : `${s.state === 'old' ? 'After a week the portal does not wake Flo by itself. ' : view.wakes ? '' : 'This portal cannot wake Flo by itself. '}${GO}`;
    lines.push(`<p id="flow-still"><strong>Nothing has moved on this map since ${when(s.since)}.</strong>${said} ${why}</p>`);
  }
  if (s.missed && !asked) {
    const what = s.missed.kind === 'empty' ? `Flo was woken, and her run ${missedHow(s.missed)}` : `Cody's run ended at ${when(s.missed.at)}, and Flo was not told.`;
    const next = !view.wakes ? `This portal cannot wake Flo by itself. ${GO}`
      : s.state === 'stopped' || refused ? '' : s.wakes >= MOST_WAKES ? `The portal has woken her ${s.wakes} times since the work last moved and does not wake her again by itself. In the factory, look at Flo's last runs.`
        : `The portal wakes her again by itself, ${s.wakes ? `after a longer wait each time. It has woken her ${s.wakes === 1 ? 'once' : `${s.wakes} times`} since the work last moved.` : 'within a few minutes.'} She then looks at what is there. When that is an unfinished pull request of Cody's, or none, she can still wait for him for up to two hours.`;
    lines.push(`<p id="flow-missed"><strong>The next step was not taken.</strong> ${what}${next ? ` ${next}` : ''}</p>`);
  }
  if (asked) {
    lines.push(asked.long
      ? `<p id="flow-asked"><strong>The factory has not said for over an hour whether it started Flo.</strong> The portal has asked it since ${when(asked.at)} and goes on asking. ${GO}</p>`
      : `<p id="flow-asked">The portal is waking Flo by itself since ${when(asked.at)}, and the factory has not answered yet. ${STARTING}</p>`);
  }
  if (refused) {
    lines.push(`<p id="flow-refused">The portal could not wake Flo by itself at ${when(refused.at)}: ${view.broken
      ? 'the factory has not accepted its calls for over an hour. A fleet admin sets it up again in fleet setup. The portal goes on trying' : escapeHtml(refused.why)}.</p>`);
  }
  if (!view.seesRuns && lines.length) lines.push('<p>This portal cannot see whether a run of Flo\'s is still going. The factory shows it.</p>');
  return lines;
}

export function goPanel(opts: {
  productId: string;
  mapId: string;
  lock: MapLock;
  canGo: boolean;
  /** Why Flo cannot be told to go yet. */
  notYet?: string;
  factoryRunner: boolean;
  /** A story of this map is being built or done. */
  workBegun: boolean;
  /** Null: Flo does not run in the factory, or this map does not count now. */
  watch?: MapWatchView | null;
  now?: number;
}): string {
  const flow = opts.lock.flow;
  const action = `/api/products/${encodeURIComponent(opts.productId)}/maps/${encodeURIComponent(opts.mapId)}/go`;
  const idle = endedWithoutWork(flow, opts.workBegun);
  const still = Boolean(opts.watch && standsStill(opts.watch)) && !isLive(flow, opts.now ?? Date.now());
  const started = !mayStartAgain(flow) && !idle && !still;
  const waiting = !flow.runId && flow.state !== 'failed' && flow.state !== 'unknown';
  const lines = [approvedLine(opts.lock)];
  if (waiting) {
    lines.push(`<p id="flow-go-status">Flo has not been started for this map yet.</p>`);
  } else {
    lines.push(`<p id="flow-go-status">${escapeHtml(flow.progress)}${flow.runId ? ` Run id: <code>${escapeHtml(flow.runId)}</code>.` : ''}</p>`);
    if (flow.result) lines.push(`<p>${escapeHtml(flow.result)}</p>`);
    if (flow.failure) lines.push(`<p class="flow-go-failure" style="color:#b91c1c">${escapeHtml(flow.failure)}</p>`);
  }
  if (idle && !still && !opts.watch?.standing.missed) lines.push(`<p id="flow-go-idle">No story of this map is being built yet. The other agents may still be preparing them. ${opts.watch?.wakes && !opts.watch.standing.refused ? 'When nothing has happened for an hour, the portal wakes Flo again by itself. You can also press Tell Flo to go' : 'When nothing has come after an hour, press Tell Flo to go'}: she looks at what is there and takes the next step from it.</p>`);
  if (opts.watch) lines.push(...standingLines(opts.watch));
  if (!started && opts.notYet) {
    lines.push(`<p id="flow-go-not-yet"><strong>Flo cannot be told to go yet.</strong> ${escapeHtml(opts.notYet)} <a href="/ui/products/${encodeURIComponent(opts.productId)}">Open the product</a></p>`);
  } else if (!started && opts.canGo) {
    lines.push(`<form method="post" action="${action}"><button type="submit" id="flow-go">Tell Flo to go</button></form>`);
  } else if (!started) {
    lines.push(`<p class="hint">A team member whose role holds decision authority tells Flo to go.</p>`);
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
