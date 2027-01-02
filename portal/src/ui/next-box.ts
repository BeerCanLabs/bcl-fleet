// The box on top of a product's page: what happens now, and what the person does next (docs/guided-setup.md, "What happens
// now"). It is made from what is stored. next-box.js reads it again from time to time; looking at it starts nothing.

import { repoSetupPath } from '../setup/github-repo-setup.ts';
import type { Step } from '../setup/steps.ts';
import type { WaitingPrd } from '../intake/waiting-prd.ts';
import type { MapProgress } from '../maps/progress.ts';
import { escapeHtml } from './html.ts';

export interface NextFacts {
  productId: string;
  /** What is left, or null when it could not be read now. */
  steps: Step[] | null;
  waiting: WaitingPrd | null;
  /** The PRD that waits can go now. */
  repoReady: boolean;
  archie: 'none' | 'working' | 'failed';
  archieWhy?: string;
  /** Who looks at the page. */
  viewer: string;
  /** Epic maps that can be approved now, and approved ones that Flo was not told to go on. */
  open: string[];
  /** Maps that Archie changes or answers about now, and ones that cannot be approved because they name a foreign repo. */
  changing?: string[];
  wrong?: Array<{ mapId: string; repo: string }>;
  /** A map being built on which the work is stopped: why, and who acts. */
  stopped?: { mapId: string; why: string };
  notStarted: string[];
  /** The demos of the maps that are being built. */
  building: MapProgress[];
}

interface Box { title: string; text?: string; link?: { href: string; label: string }; send?: true }

function boxOf(f: NextFacts): Box {
  const page = `/ui/products/${encodeURIComponent(f.productId)}`;
  const map = (id: string) => `${page}/maps/${encodeURIComponent(id)}`;
  const repo = f.steps?.find((s) => (s.id === 'connect-github' || s.id === 'add-agents') && s.state !== 'done');
  const signedIn = f.waiting ? `while ${f.waiting.by === f.viewer ? 'you are' : `${f.waiting.by} is`} signed in to the portal` : '';
  const kept = f.waiting ? `Your PRD${f.waiting.file ? ` (${f.waiting.file.name})` : ''} is kept. It goes to Archie by itself when the repo is ready, ${signedIn}.` : '';
  const repoBox = (s: Step): Box => (s.state === 'working'
    ? { title: 'Setting up the repo', text: `${s.why ?? ''} You do nothing now. ${kept}`.trim() }
    : { title: s.title, text: `${[s.state === 'blocked' ? s.why : '', s.click].filter(Boolean).join(' ')} ${kept}`.trim(), link: { href: s.link ?? repoSetupPath(f.productId), label: 'Go on' } });
  const toDo = repo && repo.state !== 'working' && repo.state !== 'later' ? repo : undefined;
  // Without the repo nothing goes on. A missing agent does not hide what can be done already.
  if (toDo?.id === 'connect-github') return repoBox(toDo);
  if (f.waiting?.problem) return { title: 'Your PRD did not reach Archie', text: `${f.waiting.problem} It is kept, so you need not choose it again. Or send another one below.`, send: true };
  if (f.archie === 'working') return { title: 'Archie is drawing the map', text: 'That takes some minutes. You do nothing now.' };
  if (f.open.length) return { title: 'Your map is ready', text: `Read it, then press "Approve and start building" on it.${f.open.length > 1 ? ` ${f.open.length} maps wait for you.` : ''}`, link: { href: map(f.open[0]!), label: 'Open the map' } };
  if (f.wrong?.length) return { title: 'The map needs a correction', text: `It names the repo ${f.wrong[0]!.repo}, which is not this product's, so it cannot be approved. Tell Archie on it which repo it is.`, link: { href: map(f.wrong[0]!.mapId), label: 'Open the map' } };
  if (f.changing?.length) return { title: 'Archie is changing the map', text: 'That takes some minutes. You do nothing now.', link: { href: map(f.changing[0]!), label: 'Open the map' } };
  // Flo cannot be told to go while an agent is missing.
  if (f.notStarted.length && !toDo) return { title: 'The map is approved, and building has not started', text: 'Open it and press "Tell Flo to go".', link: { href: map(f.notStarted[0]!), label: 'Open the map' } };
  if (f.building.length) {
    for (const p of f.building) {
      const at = p.demos.findIndex((d) => d.state === 'waiting' && d.try_it);
      if (at >= 0) {
        const demo = p.demos[at]!;
        return { title: `Try demo ${at + 1}`, text: demo.name, link: { href: `/ui/demos/${encodeURIComponent(f.productId)}/${encodeURIComponent(p.map)}`, label: `Try demo ${at + 1}` } };
      }
    }
    if (toDo) return repoBox(toDo);
    if (f.stopped) return { title: 'The work waits', text: f.stopped.why, link: { href: map(f.stopped.mapId), label: 'Open the map' } };
    const first = f.building.find((p) => p.done < p.total);
    if (!first) return { title: 'All demos are done', link: { href: `/ui/demos/${encodeURIComponent(f.productId)}/${encodeURIComponent(f.building[0]!.map)}`, label: 'See the demos' } };
    const [done, total] = f.building.reduce(([d, t], p) => [d! + p.done, t! + p.total], [0, 0]);
    return { title: 'Being built', text: `${done} of ${total} demos are done. You do nothing now.`, link: { href: map(first.map), label: 'See how it goes' } };
  }
  if (f.archie === 'failed' && !f.waiting) return { title: 'Archie could not draw the map', text: f.archieWhy ?? '', link: { href: `${page}#prd`, label: 'Send the PRD again' } };
  if (repo) return repoBox(repo);
  if (f.waiting) {
    return f.repoReady ? { title: 'Your PRD waits to be sent', text: `It goes to Archie by itself within a few minutes, ${signedIn}.`, send: true }
      : { title: 'Setting up the repo', text: `You do nothing now. ${kept}` };
  }
  if (!f.steps) return { title: 'Looking', text: 'The factory has not answered yet. This box tries again by itself.' };
  return { title: 'Add your PRD', text: 'Archie draws the map from it.', link: { href: `${page}#prd`, label: 'Add it below' } };
}

export function nextBox(f: NextFacts): string {
  const box = boxOf(f);
  const link = box.link ? `<p><a class="next-go" href="${escapeHtml(box.link.href)}">${escapeHtml(box.link.label)}</a></p>` : '';
  const send = box.send ? `<form method="post" action="/ui/products/${escapeHtml(f.productId)}/prd"><input type="hidden" name="prd" value=""><button type="submit">Send it now</button></form>` : '';
  return `<section class="card" id="next-box" aria-live="polite"><h2>What happens now</h2><p class="next-title">${escapeHtml(box.title)}</p>${box.text ? `<p>${escapeHtml(box.text)}</p>` : ''}${link}${send}</section>`;
}
