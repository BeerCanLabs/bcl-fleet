// Signed-in product pages for pasting a PRD and opening a session with Archie.

import { intentMapLine } from '../intake/archie-runs.ts';
import { escapeHtml, wordmarkHtml } from './html.ts';
import { mainRepoWaited, repoProtected, type Product } from '../registry/product.ts';
import { isProductMember, whyNotRemoved } from '../intake/access.ts';
import { toOnboard } from '../setup/flow-run.ts';
import { isUnfinished } from '../fleet/run-watch.ts';
import type { ArchieSession } from '../intake/store.ts';
import type { ArchieRunRecord } from '../intake/factory-archie.ts';
import type { DraftRevision } from '../intake/drafts.ts';
import { readablePrdHtml } from './prd.ts';
import { fileSummary, PRD_FILE_ACCEPT } from '../intake/prd-file.ts';
import { repoQuestion, sameRepo } from '../setup/repo-ownership.ts';
import { whoText, type Step } from '../setup/steps.ts';
import { githubWebOrigin } from '../setup/github-urls.ts';
import { listOf, notOnRepoText, REPO_RENAMED, repoSetupPath, type AppOnRepo, type RepoOnPage, type RepoSetupState } from '../setup/github-repo-setup.ts';

const PAGE_CSS = `
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%}
  body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#e8f1f5;background-color:#040c18;background-image:radial-gradient(circle at 92% 14%, rgba(20, 184, 166, 0.22), transparent 44%),linear-gradient(rgba(56, 189, 248, 0.055) 1px, transparent 1px),linear-gradient(90deg, rgba(56, 189, 248, 0.055) 1px, transparent 1px),linear-gradient(180deg,#061322 0%,#040c18 100%);background-size:auto,32px 32px,32px 32px,auto;background-attachment:fixed;min-height:100vh}
  a{color:#7fe3d6}
  .top{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:18px 32px;border-bottom:1px solid rgba(56,189,248,.14)}
  .wordmark{display:inline-flex;align-items:baseline;gap:10px;font-weight:700;font-size:18px;letter-spacing:.3px;color:#fff;text-decoration:none}
  .wordmark .co{font-weight:700;color:#fff}
  .wordmark .sep{font-weight:400;color:rgba(148,184,204,.55)}
  .wordmark .portal{font-weight:500;font-size:16px;color:#b7d0dc}
  nav a{margin-left:1rem;text-decoration:none}
  .who{color:#8fb3c2;font-size:13px}
  .wrap{max-width:920px;margin:0 auto;padding:36px 32px 80px}
  h1{font-size:36px;line-height:1.15;margin:0 0 8px;color:#fff}
  .sub{color:#a9cbd6;font-size:18px;margin:0 0 28px}
  .card{background:rgba(7, 20, 36, 0.86);border:1px solid rgba(56, 189, 248, 0.22);border-radius:18px;padding:22px 24px;margin:0 0 18px}
  .card h2{font-size:15px;text-transform:uppercase;letter-spacing:1.2px;color:#8fd8cd;margin:0 0 12px}
  .next-title{font-size:24px;font-weight:700;color:#fff;margin:0 0 6px;line-height:1.25}
  #next-box{border-color:#14b8a6;overflow-wrap:anywhere}
  #next-box button{margin-top:0}
  a.next-go{display:inline-block;background:#14b8a6;color:#04131c;border-radius:12px;padding:10px 20px;font-weight:700;text-decoration:none}
  @media (max-width:640px){.top{flex-wrap:wrap;padding:14px 16px}nav a{margin:0 1rem 0 0}.wrap{padding:24px 16px 60px}h1{font-size:28px}}
  ul.products{list-style:none;margin:0;padding:0}
  ul.products li{padding:12px 0;border-bottom:1px solid rgba(56,189,248,.12)}
  ul.products li:last-child{border-bottom:0}
  label{display:block;margin-top:1rem;font-weight:600;color:#bfe9e3}
  textarea{width:100%;min-height:280px;margin-top:.4rem;background:#071422;border:1px solid rgba(56,189,248,.22);border-radius:10px;padding:12px 14px;color:#fff;font:14px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  textarea:focus{outline:2px solid #14b8a6;border-color:transparent}
  button{margin-top:1.25rem;background:#14b8a6;color:#04131c;border:0;border-radius:12px;padding:12px 22px;font:inherit;font-weight:700;cursor:pointer}
  button.secondary{background:transparent;color:#7fe3d6;border:1px solid rgba(56,189,248,.35);padding:8px 16px;margin:0 0 16px}
  a.big-button{display:inline-block;background:#14b8a6;color:#04131c;border-radius:12px;padding:16px 28px;font-size:1.15rem;font-weight:700;text-decoration:none}
  blockquote{margin:.5rem 0;padding:.5rem 1rem;border-left:3px solid rgba(56,189,248,.35);overflow-wrap:anywhere}
  label input{display:block;width:100%;max-width:420px;margin:.4rem 0 1rem;background:#071422;border:1px solid rgba(56,189,248,.22);border-radius:10px;padding:10px 14px;color:#fff;font:inherit}
  .alert{background:rgba(176,0,32,.18);color:#ffb4c0;padding:.7rem .9rem;border-radius:10px;margin:0 0 16px}
  .chat{display:flex;flex-direction:column;min-height:520px;background:rgba(7, 20, 36, 0.86);border:1px solid rgba(56, 189, 248, 0.22);border-radius:20px;overflow:hidden}
  .chat-head{display:flex;align-items:center;gap:12px;padding:14px 18px;background:rgba(8,28,44,.72);border-bottom:1px solid rgba(56,189,248,.18)}
  .chat-head .t{font-weight:700;color:#fff}
  .chat-head .role{color:#9fd4cc;font-size:13px}
  .log{flex:1;padding:18px;display:flex;flex-direction:column;gap:10px}
  .msg{max-width:92%;padding:12px 14px;border-radius:14px;white-space:pre-wrap}
  .msg.member{align-self:flex-end;background:#12344a;color:#e8f1f5}
  .msg.member.prd-msg{align-self:stretch;max-width:100%;white-space:normal}
  .msg.archie{align-self:flex-start;background:#0f3d38;color:#e8f1f5}
  .prd h2{font-size:20px;line-height:1.3;margin:0 0 6px;color:#fff}
  .prd h3{font-size:13px;text-transform:uppercase;letter-spacing:1px;color:#8fd8cd;margin:16px 0 8px}
  .prd h4{font-size:14px;margin:12px 0 6px;color:#d5eef3}
  .prd p,.prd li{margin:0 0 6px}
  .prd .as-written{white-space:pre-wrap;overflow-wrap:anywhere}
  .hint{color:#8fb3c2;font-size:14px;margin:.4rem 0 0}
  input[type=file]:focus-visible{outline:2px solid #14b8a6;border-color:transparent}
  .prd ul{margin:0;padding-left:1.2rem}
  .prd .prd-meta{color:#9fd4cc;font-size:13px}
  .prd .outcome{margin:0 0 12px}
  .prd .caps{list-style:none;padding:0}
  .prd .cap{padding:10px 0;border-top:1px solid rgba(56,189,248,.12)}
  .meta{color:#8fb3c2;font-size:13px;margin:0 0 16px}
  .draft a{font-weight:700}
  .epics{margin:0;padding-left:1.2rem}
  .epics li{margin:0 0 8px}
  .history{margin:0;padding-left:1.2rem;color:#c5dde6}
  .step-state{display:inline-block;min-width:64px;margin-right:8px;padding:1px 8px;border-radius:8px;font-size:13px;text-align:center;border:1px solid rgba(56,189,248,.35);color:#b7d0dc}
  [data-state="done"] .step-state{background:#0f3d38;color:#8fe8d8;border-color:transparent}
  [data-state="next"] .step-state{background:#14b8a6;color:#04131c;font-weight:700;border-color:transparent}
  [data-state="working"] .step-state{background:#1e3a5f;color:#cfe6ff;border-color:transparent}
  [data-state="blocked"] .step-state{background:#4a2a22;color:#ffd9c7;border-color:transparent}
`;

export function shell(opts: { title: string; company: string; principal: string; isAdmin: boolean; body: string }): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(opts.title)} - Product portal</title>
  <style>${PAGE_CSS}</style>
</head>
<body>
  <header class="top">
    ${wordmarkHtml(opts.company)}
    <nav>
      <a href="/ui/products">Products</a>
      <a href="/ui/setup/product">Set up a product</a>
      ${opts.isAdmin ? '<a href="/ui/admin/settings">Fleet admin</a>' : ''}
      <span class="who">${escapeHtml(opts.principal)}</span>
    </nav>
  </header>
  <main class="wrap">
    ${opts.body}
  </main>
</body>
</html>`;
}

export function productsPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  products: Product[];
}): string {
  const items = opts.products.length
    ? `<ul class="products">${opts.products.map((p) => `<li><a href="/ui/products/${escapeHtml(p.productId)}">${escapeHtml(p.name)}</a> <span class="who">${escapeHtml(p.productId)}</span></li>`).join('')}</ul>`
    : '<p class="sub">No registered products are open to you yet. Set up a product, then come back here.</p>';
  return shell({
    title: 'Products',
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `<h1>Your products</h1><p class="sub">Open a registered product to send a PRD and meet Archie.</p><div class="card">${items}</div>`,
  });
}

function runnerLabel(runner: 'factory' | 'local-stand-in' | undefined): string {
  return runner === 'factory' ? 'Archie in the factory' : 'local stand-in (no factory configured; the portal drafted this map itself)';
}

/** The latest Archie run for the product, shown on the product page. */
export function archieRunCard(productId: string, run: ArchieRunRecord | null | undefined): string {
  if (!run) return '';
  const state = run.state === 'succeeded' ? 'finished' : run.state;
  const link = `<a href="/ui/products/${escapeHtml(productId)}/archie/${escapeHtml(run.sessionId)}">Open the session with Archie</a>`;
  return `<div class="card archie-run" data-archie-state="${escapeHtml(run.state)}">
        <h2>Latest PRD for Archie</h2>
        <p class="archie-runner">${run.runner === 'factory' ? `Archie in the factory${run.archieAgentId ? ` (${escapeHtml(run.archieAgentId)})` : ''}` : 'Local stand-in (no factory configured)'}</p>
        <p>Status: ${escapeHtml(state)}. ${escapeHtml(run.progress)}</p>
        ${run.failure && !run.progress.includes(run.failure) ? `<div class="alert" role="alert">${escapeHtml(run.failure)}</div>` : ''}
        ${run.intentMap ? `<p class="archie-intent-map">${escapeHtml(intentMapLine(run.intentMap))}</p>` : ''}
        <p>${link}</p>
      </div>`;
}

/** What the product team still has to say about the product's repo, or that Flo can be started again, with the way there. */
function repoNotice(product: Product, repoSetup = false, connectUrl = ''): string {
  const waits = repoSetup && product.floToTell?.length && !mainRepoWaited(product) && !(product.flowRun && isUnfinished(product.flowRun.state));
  return (waits ? `<div class="alert" role="alert">Flo has not started on ${escapeHtml(listOf(product.floToTell!))} yet. <a href="${escapeHtml(repoSetupPath(product.productId))}">Start her</a></div>` : '') + openQuestion(product, repoSetup, connectUrl);
}

function openQuestion(product: Product, repoSetup: boolean, connectUrl: string): string {
  if (repoSetup && product.kind === 'new' && !product.repos.length && (!product.flowRun || product.flowRun.progress === REPO_RENAMED)) {
    return `<div class="alert" role="alert">This product has no repo yet. <a href="${escapeHtml(repoSetupPath(product.productId))}">Create its repo on GitHub</a></div>`;
  }
  if (connectUrl) return `<div class="alert" role="alert">${escapeHtml(listOf(product.reposToProve ?? []))} ${(product.reposToProve?.length ?? 0) > 1 ? 'are' : 'is'} not connected to this product yet. <a href="${escapeHtml(connectUrl)}">Connect on GitHub</a></div>`;
  const q = repoQuestion(product);
  const stopped = toOnboard(product) && ['failed', 'unknown', 'lost'].includes(product.flowRun?.state ?? '');
  if (!q && !stopped) return '';
  const text = !q ? product.flowRun?.failure || product.flowRun?.progress || 'Flo did not finish setting this product up.'
    : q.kind === 'claimed' ? `The repo ${q.repo} already belongs to another product in this fleet. Use another repo${product.kind === 'new' ? ' name' : ''}.`
      : q.kind === 'prove' ? `${q.repo} is not registered for this product yet. First someone who may write to it shows that it is your team's.`
      : q.kind === 'protect' ? `Flo protects the default branch of ${q.repo} only after you prove that the repo is yours.`
        : q.kind === 'not-proven' ? `It is not proven that ${q.repo} is yours, so nothing in it was changed.`
          : `A repo named ${q.repo} already exists, so Flo stopped before changing anything in it. Prove that it is yours, or use another repo name.`;
  return `<div class="alert" role="alert">${escapeHtml(text)} <a href="/ui/setup/product?repo=${encodeURIComponent(product.productId)}">Carry on with Flo</a></div>`;
}

/** What keeps the product's team on the factory from being as it should be (setup/product-teams.ts). */
const teamNotice = (p: Product): string => (p.factoryTeam?.problem ? `<div class="alert" role="alert">${escapeHtml(p.factoryTeam.problem)}</div>` : '');

/** Whether an agent could merge its own work, on every product that has a repo. Unknown is a warning too. */
function protectionNotice(p: Product): string {
  const look = p.branchLook;
  if (!p.repos.length) return '';
  const many = p.repos.length > 1;
  const which = (state: boolean | null) => p.repos.filter((r) => repoProtected(p, r) === state);
  const [open, unknown] = [which(false), which(null)];
  const when = look ? `when Flo last reported, on ${escapeHtml(look.at.slice(0, 10))}` : 'when Flo set the repo up or was asked to protect it';
  // An older look at several repos did not say which one it was.
  const unnamed = look?.protected === false && !look.open && look.repos.length > 1;
  if (!open.length && !unknown.length) return `<p class="branch-protection">${many ? 'The default branch of every repo' : 'The default branch'} was protected ${when}.</p>`;
  const notSafe = `was not protected ${when}, so an agent ${look ? 'could' : 'may be able to'} merge its own work.`;
  const what = [
    open.length ? `The default branch${many ? ` of ${escapeHtml(listOf(open))}` : ''} ${notSafe}` : unnamed ? `The default branch of at least one repo ${notSafe}` : '',
    unknown.length && !unnamed ? `Nobody has confirmed that the default branch of ${many ? escapeHtml(listOf(unknown)) : 'every repo'} is protected, so an agent may be able to merge its own work.` : '',
  ].filter(Boolean).join(' ');
  return `<div class="alert branch-protection" role="alert">Warning: ${what} Work carries on. To close this gap, a person who owns the repo turns on a ruleset on GitHub that requires a pull request, one approval that new commits dismiss, and the test check. Flo looks again each time an approved map is started.</div>`;
}

/** Looks every 5 seconds whether Flo is on the repos the page waits for, and shows the next step then. */
export const FLO_WATCH_SCRIPT = `
const w = document.querySelector('[data-flo-watch]');
if (w) {
  const want = JSON.parse(w.dataset.repos);
  const orgs = JSON.parse(w.dataset.installs || '[]');
  let looks = 0;
  const look = async () => {
    try {
      const r = await fetch(w.dataset.floWatch, { headers: { accept: 'application/json' } });
      const j = r.ok ? await r.json() : null;
      const is = (x, states) => j.repos.some((y) => y.repo === x && states.includes(y.flo));
      if (j && ((want.length && want.every((x) => is(x, ['on']))) || orgs.some((x) => is(x, ['on', 'missing'])))) return location.replace(location.pathname);
    } catch {}
    if (++looks < 720) setTimeout(look, 5000);
    else w.innerHTML = 'This page stopped checking. <a href="">Check again</a>';
  };
  setTimeout(look, 5000);
}`;

/** The one element of a page that the script looks for: which repos wait for Flo, and which for her on the organization. */
function floWatch(productId: string, repos: string[], installs: string[]): string {
  if (!repos.length && !installs.length) return '';
  const ask = [...repos, ...installs].map((r) => `&repo=${encodeURIComponent(r)}`).join('');
  return `<p data-flo-watch="${escapeHtml(`/portal-api/products/${encodeURIComponent(productId)}/github?check=flo${ask}`)}" data-repos="${escapeHtml(JSON.stringify(repos))}" data-installs="${escapeHtml(JSON.stringify(installs))}">This page checks every 5 seconds and moves on by itself.</p><script>${FLO_WATCH_SCRIPT}</script>`;
}

/** Under a link to an app on GitHub: someone who may not manage the app is shown "page not found" there. */
function notFoundLine(org: string): string {
  const page = escapeHtml(`${githubWebOrigin()}/organizations/${encodeURIComponent(org)}/settings/installations`);
  return `<p class="sub">GitHub says 'page not found'? Then you may not manage this app: ask an organization owner, and send them this link: <a href="${page}" target="_blank" rel="noopener noreferrer">${page}</a></p>`;
}

const bigLink = (url: string, label: string) => `<p><a class="big-button" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a></p>`;

/** Flo's app is not on the organization at all: an owner installs it before a repo can be added to it. */
function installFloCard(org: string, url: string | undefined, isAdmin: boolean): string {
  const name = escapeHtml(org);
  return `<div class="card"><h2>An organization owner installs Flo on ${name} first</h2><p>Flo is not installed on ${name}, so no repo of it can be added to her yet.</p>${url ? bigLink(url, `Install Flo on ${name}`) + notFoundLine(org) : ''}${isAdmin ? '<p><a href="/ui/setup">Fleet setup</a> has this step.</p>' : ''}</div>`;
}

/** The first step: Flo is added to the repos on GitHub, by hand. */
function addFloCard(x: NonNullable<RepoSetupState['addFlo']>[number], here: string, watch: string, otherRepo = ''): string {
  const repos = escapeHtml(listOf(x.repos));
  const org = x.repos[0]!.split('/')[0]!;
  const ask = `Please add the GitHub App Flo to ${listOf(x.repos)}: ${x.link ? `open ${x.link} , choose` : 'open its page on GitHub, choose'} ${org}, then "Only select repositories", add ${listOf(x.repos)}, keep those already chosen, and press Save.`;
  const press = x.link ? bigLink(x.link, `Add Flo to ${repos} on GitHub`) + notFoundLine(org) : `<p><strong>Open Flo's GitHub App on GitHub and add it to ${repos}.</strong></p>`;
  const next = `<p>Is the name ${repos} right? GitHub cannot tell a wrong name from a repo that Flo is not on.${otherRepo ? ` <a href="${escapeHtml(otherRepo)}">Use another repo</a>` : ''}</p>${x.unsure ? '<p>This page cannot see GitHub for you.</p>' : watch}<p><a href="${here}?added=1">I have added Flo, go on</a></p>`;
  return `<div class="card"><h2>Add Flo to ${repos}</h2>${x.refused ? `<div class="alert" role="alert">${escapeHtml(notOnRepoText(listOf(x.refused)))}</div>` : ''}${press}
    <ol><li>Choose the organization ${escapeHtml(org)}, if GitHub asks.</li><li>Choose "Only select repositories".</li><li>Add ${repos}.</li><li>Keep the repos that are already chosen.</li><li>Press "Save".</li></ol>
    <p>If GitHub shows "Request" instead of "Save", press it, or send this to an owner of ${escapeHtml(org)}:</p><blockquote>${escapeHtml(ask)}</blockquote>${next}</div>`;
}

/** The product's repos on GitHub: how the last step went, each repo with its agents, and what can be done now. Drawn from the state that the JSON address answers. */
export function repoSetupPage(opts: { company: string; principal: string; isAdmin: boolean; product?: Product; state: RepoSetupState; /** The person said that Flo is added now. */ added?: boolean; /** A PRD is kept or was sent already. */ hasPrd?: boolean }): string {
  const { product: p, state: s } = opts;
  const here = p ? escapeHtml(repoSetupPath(p.productId)) : '';
  const form = (action: string, inner: string) => `<form method="post" action="${here}"><input type="hidden" name="action" value="${action}">${inner}</form>`;
  const button = (action: string, label: string) => form(action, `<button type="submit">${label}</button>`);
  const list = (items: string[], tag = 'ul') => `<${tag}>${items.map((x) => `<li>${x}</li>`).join('')}</${tag}>`;
  const warningBox = (text: string, more = '') => `<div class="alert" role="alert">${escapeHtml(text)}${more}</div>`;
  const link = (x: AppOnRepo, label: string) => (x.url ? `<a href="${escapeHtml(x.url)}">${label}</a>` : label);
  const carryOn = p ? ` <a href="/ui/setup/product?repo=${encodeURIComponent(p.productId)}">Carry on with Flo</a>` : '';
  const parts: string[] = [];
  const cards: string[] = [];
  const outcome = s.result;
  const went = outcome?.finish;
  // Flo is added first, unless the person says that she is added now.
  const first = s.addFlo?.[0];
  const addStep = opts.added ? undefined : first;
  // That she is missing is said once, in the first step, and not at all once she is there.
  const staleMissing = (repo: string) => Boolean(opts.added || addStep?.refused?.includes(repo) || s.repos.find((r) => r.repo === repo)?.agents.some((a) => a.name === 'Flo' && a.state === 'on'));
  const toTeam = p ? ` <a href="/ui/products/${encodeURIComponent(p.productId)}#team">The product's team</a>` : '';
  if (went?.kind === 'problem') {
    parts.push(went.used === 'repo_missing' && outcome!.repos.every(staleMissing) ? '' : warningBox(went.message, went.used === 'not_repo_admin' ? toTeam : ''), went.login ? `<p>GitHub account: ${escapeHtml(went.login)}.</p>` : '', outcome!.flo ? warningBox(outcome!.flo) : '');
    if (went.ssoUrl) parts.push(`<p><a href="${escapeHtml(went.ssoUrl)}">Authorize single sign-on on GitHub</a></p>`);
    if (p && went.repoExists) parts.push(`<p><a href="/ui/setup/product?repo=${encodeURIComponent(p.productId)}">Decide about the repo</a></p>`);
  } else if (went) {
    const said = { added: 'added', already: 'was there already', 'not-installed': 'is not installed on the organization yet', refused: 'GitHub refused', unknown: 'not known' };
    const account = (login: string | undefined) => (login ? ` GitHub account: ${escapeHtml(login)}.` : ' The factory did not say which GitHub account was used.');
    const starts = outcome!.flo === '' ? ' Flo now sets up the rest.' : '';
    // With several repos only what went wrong is told for each one.
    const well = went.repos.length > 1 ? went.repos.filter((r) => !r.problem && r.apps.every((x) => ['added', 'already', 'not-installed'].includes(x.result))) : [];
    if (well.length) parts.push(`<p>Done on GitHub: ${escapeHtml(listOf(well.map((r) => r.repo)))}.${account(went.login ?? well[0]!.login)}${starts}</p>`);
    for (const r of went.repos.filter((x) => !well.includes(x))) {
      const full = escapeHtml(r.repo);
      if (r.refused === 'repo_missing' && staleMissing(r.repo)) continue;
      if (r.problem) parts.push(warningBox(r.problem, r.refused === 'not_repo_admin' ? toTeam : ''));
      if (r.problem && !r.apps.length) continue;
      parts.push(`<p>${r.createdNow ? `${full} is created.` : r.madeEarlier ? `${full} was created for this product in an earlier try.` : `This is what happened on ${full}.`}${r.admin ? ' You are its admin.' : ''}`
        + `${account(went.login ?? r.login)}${well.length ? '' : starts}</p>`,
        list(r.apps.map((x) => `${escapeHtml(x.name)}: ${said[x.result]}`)));
    }
    parts.push(outcome!.flo ? warningBox(outcome!.flo, carryOn) : '', outcome!.floWaits && !s.floWorking ? '<p>Flo starts once her app is on the repo. Do this step again then.</p>' : '');
  }
  if (outcome?.notKept) parts.push(warningBox('What was done on GitHub is done, but the portal could not write it down in the product\'s record.'));
  const ready = p && !s.working && !s.problem && s.repos.some((r) => r.registered || r.createdBy);
  const back = `${ready && !opts.hasPrd ? `<p><a href="/ui/products/${encodeURIComponent(p.productId)}">Upload a PRD</a> or <a href="/ui/setup/product?repo=${encodeURIComponent(p.productId)}">chat with Flo</a>.</p>` : ''}<p><a href="${p ? `/ui/products/${encodeURIComponent(p.productId)}` : '/ui/products'}">${p ? 'Go on to the product' : 'Your products'}</a></p>`;
  if (s.working) {
    const minutes = Math.max(1, Math.ceil(s.working.msLeft / 60_000));
    parts.push(s.working.unanswered ? `<p>The factory did not say whether it is done with the product's repo, so nothing else is started for it now. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.</p>`
      : `<p>The product's repo is being set up on GitHub now. This can take a minute. The result is on <a href="${here}">this step's page</a> when it is done.</p>`);
  } else if (s.problem) {
    parts.push(warningBox(s.problem), p ? `<p><a href="${here}">Back to this step</a></p>` : '');
  } else {
    const flo = (r: RepoOnPage) => r.agents.find((a) => a.name === 'Flo');
    const uninstalled = s.create ? [] : s.repos.filter((r) => !r.problem && flo(r)?.state === 'not-installed');
    for (const org of new Set(uninstalled.map((r) => r.repo.split('/')[0]!))) {
      cards.push(installFloCard(org, uninstalled.filter((r) => r.repo.startsWith(`${org}/`)).map((r) => flo(r)?.url).find(Boolean), opts.isAdmin));
    }
    // One element is watched for the whole page. Where Flo is added by hand too, it is on that card.
    if (uninstalled.length && p && !(s.addFlo && addStep)) cards.push(`<div class="card">${floWatch(p.productId, [], uninstalled.map((r) => r.repo))}</div>`);
    const oneStep = Boolean(s.signIn || s.addFlo);
    const many = s.repos.length > 1;
    // With the sign-in the other apps need no link of their own, unless the sign-in was tried and left them out.
    const linksOn = (r: RepoOnPage) => !oneStep || (went?.kind === 'done' && went.repos.some((x) => x.apps.length > 0 && sameRepo(x.repo, r.repo)));
    const agents = (r: RepoOnPage): string => {
      const named = (state: AppOnRepo['state'], label = (x: AppOnRepo) => escapeHtml(x.name)) => r.agents.filter((x) => x.state === state).map(label);
      const links = linksOn(r);
      const [on, missing, unknown] = [named('on'), named('missing', (x) => (links ? link(x, escapeHtml(x.name)) : escapeHtml(x.name))), named('unknown')];
      const kept = r.agents.some((x) => x.fromSignIn) ? ' This is from the last sign-in; it could not be checked on GitHub now.' : '';
      if (on.length === r.agents.length) return kept ? `All six agents were added.${kept}` : 'All six agents are on it.';
      return [!on.length && missing.length && !links ? 'No agent is on it yet.' : missing.length ? `Missing: ${missing.join(', ')}.` : '',
        unknown.length ? `Could not be checked now: ${unknown.join(', ')}.` : ''].filter(Boolean).join(' ');
    };
    const repoPart = (r: RepoOnPage, i: number): string => {
      const full = escapeHtml(r.repo);
      const drop = !r.registered && !s.create && many && !s.floWorking ? form('leave-out', `<input type="hidden" name="repo" value="${full}"><button type="submit" class="secondary">Leave ${full} out</button>`) : '';
      if (r.problem) return warningBox(r.problem) + drop;
      return `<p><strong>${full}</strong>${many && !i ? ' (main repo)' : ''}: ${agents(r)}`
        + `${!r.registered && !s.create && r.agents.some((x) => x.state === 'on') ? ' It is not connected to this product yet.' : ''}`
        + `${r.createdBy && !(went?.kind === 'done' && went.repos.some((x) => x.createdNow)) ? ` It was created by ${escapeHtml(r.createdBy)}.` : ''}</p>${drop}`;
    };
    parts.push(...s.repos.map(repoPart));
    if (s.board && !s.create && !s.floWorking) parts.push(`<p>${escapeHtml(s.board)}</p>`);
    for (const org of new Set(s.repos.map((r) => r.repo.split('/')[0]!))) {
      const off = new Map(s.repos.filter((r) => r.repo.startsWith(`${org}/`)).flatMap((r) => r.agents.filter((x) => x.state === 'not-installed' && !(x.name === 'Flo' && !s.create))).map((x) => [x.name, x]));
      if (off.size) parts.push(`<p>Fleet setup is not finished: ${escapeHtml(listOf([...off.keys()]))} ${off.size === 1 ? 'is' : 'are'} not installed on ${escapeHtml(org)}. An organization owner installs ${off.size === 1 ? 'it' : 'them'} once: ${[...off.values()].map((x) => link(x, escapeHtml(x.name))).join(', ')}. The others are not held up by it.</p>`);
    }
    if (s.repos.some((r) => linksOn(r) && r.agents.some((x) => x.state === 'missing' && x.url))) parts.push('<p class="sub">An admin of the repo can add an agent that is missing: open its link, choose "Only select repositories", pick the repo and press Save. If GitHub does not offer it, your organization has turned off adding repos for repo admins, and an organization owner does it.</p>');
    if (many) parts.push(`<p class="sub">${p?.board ? 'The board, the stories' : 'The stories'} and the test and deploy jobs are on the main repo. The agents can work in all of them.${p && !p.board ? ' The portal has no board on record for this product.' : ''}</p>`);
    if (s.floWorking) parts.push('<p>Flo is working on this product now.</p>');
    else if (s.create && !(went?.kind === 'problem' && went.repoExists) && !(went?.kind === 'done' && !outcome!.floWaits)) {
      const repo = escapeHtml(s.create.repo);
      parts.push(s.signIn ? `<p>You authorize this once on GitHub. Then, as you and only for this repo:</p>${list([`${repo} is created (${escapeHtml(s.create.visibility)})`, 'the GitHub Apps of Flo, Archie, Cody, Rev, Tessa and Thanos are added to it'])}
        <p>Your authorization is used at once and not kept. No agent sees it.</p>${button('github', 'Continue to GitHub')}<p class="sub">You may not create repos on GitHub?</p>`
        : `<p>Flo creates ${repo} (${escapeHtml(s.create.visibility)}).</p>`, button('flo', 'Let Flo create it'));
    } else if (!s.create && oneStep) {
      const signCard = (all: string[], more = '') => `<div class="card"><h2>Connect ${all.length > 1 ? 'the repos' : 'the repo'}</h2><p>GitHub shows whether you are an admin of ${escapeHtml(listOf(all))}.${all.length > 1 ? ' It opens once for each repo and asks you only the first time.' : ''} The agents that are missing are then added as you, and to no other repo. Your authorization is used at once and not kept.</p>${form('github', `${more}<button type="submit">Sign in with GitHub</button>`)}</div>`;
      if (outcome?.goOn && s.signIn) cards.push(`<div class="card"><h2>${went?.kind === 'done' ? went.repos.length : 0} repos are done</h2><p>${s.signIn.repos.length} ${s.signIn.repos.length === 1 ? 'is' : 'are'} left. Flo starts after the last one.</p>${button('github', 'Go on')}</div>`);
      else {
        const waiting = new Set(s.addFlo?.flatMap((x) => x.repos));
        const ready = (s.signIn?.repos ?? []).filter((r) => !waiting.has(r));
        if (ready.length) cards.push(signCard(ready));
        // Only a repo that is not connected yet can be replaced.
        const otherRepo = p && s.repos.length === 1 && !s.repos[0]!.registered ? `/ui/setup/product?repo=${encodeURIComponent(p.productId)}` : '';
        if (addStep && p) cards.push(addFloCard(addStep, here, floWatch(p.productId, addStep.unsure ? [] : addStep.repos, uninstalled.map((r) => r.repo)), otherRepo));
        else if (first) cards.push(signCard(first.repos, '<input type="hidden" name="added" value="1">'));
      }
    }
    if (s.floWaitsFor && !s.floWorking) parts.push(`<p>Flo starts when the main repo, ${escapeHtml(s.floWaitsFor)}, is connected or left out.</p>`);
    if (s.floCanStart && !s.floWorking) parts.push(`<p>Flo has not started on ${escapeHtml(listOf(p?.floToTell ?? []))} yet.</p>${button('flo', 'Start Flo')}`);
    if (p && !s.create && p.repos.length) {
      const jobs = s.setUp?.jobs;
      cards.push(`<div class="card"><h2>Repo protection</h2>${protectionNotice(p)}${jobs ? `<p>Test and deploy jobs: ${jobs.url ? `<a href="${escapeHtml(jobs.url)}">${escapeHtml(jobs.state)}</a>` : escapeHtml(jobs.state)}.</p>` : ''}</div>`);
    }
    if (s.mayAddRepo && !s.floWorking) {
      cards.push(`<div class="card"><h2>Add another repo</h2>${form('add-repo', '<label for="repo">Repo<input id="repo" name="repo" required placeholder="owner/name" autocomplete="off"></label><button type="submit" class="secondary">Add this repo</button>')}</div>`);
    }
  }
  return shell({ title: 'Repo on GitHub', company: opts.company, principal: opts.principal, isAdmin: opts.isAdmin,
    body: `<h1>${p ? escapeHtml(p.name) : 'Repo on GitHub'}</h1><div class="card">${parts.filter(Boolean).join('\n')}</div>${cards.join('\n')}${back}` });
}

/** Who may open the product, and where one more person is added. */
function teamCard(p: Product, principal: string): string {
  const action = `/ui/products/${escapeHtml(p.productId)}/team`;
  const mayChange = isProductMember(p, principal);
  const remove = (m: Product['team'][number]) => (mayChange && !whyNotRemoved(p, principal, m.id)
    ? ` <form method="post" action="${action}" style="display:inline"><input type="hidden" name="remove" value="${escapeHtml(m.id)}"><button type="submit" class="secondary" aria-label="Remove ${escapeHtml(m.id)}">Remove</button></form>` : '');
  const add = `<form method="post" action="${action}"><label for="member">Add a person<input id="member" name="member" required placeholder="user:pat" autocomplete="off"></label><button type="submit" class="secondary">Add to the team</button></form><p class="sub">The person signs in to this portal once before you add them. They can then open the product.</p>`;
  return `<div class="card" id="team"><h2>Team</h2><ul>${p.team.map((m) => `<li>${escapeHtml(m.id)}: ${escapeHtml(m.role.replaceAll('_', ' '))}${remove(m)}</li>`).join('')}</ul>${mayChange ? add : '<p class="sub">People on the team add and remove others.</p>'}</div>`;
}

/** The steps of the list of what is left (setup/steps.ts), with what to do now. */
function stepsPart(p: Product, steps: Step[] | null): string {
  if (!steps) return '<div class="card" id="steps"><h2>What is left</h2><p>The factory has not answered yet, so this can\'t be shown now. Reload the page in a moment.</p></div>';
  if (!steps.length) return '';
  const done = steps.filter((s) => s.state === 'done').length;
  const here = `/ui/products/${encodeURIComponent(p.productId)}`;
  const row = (s: Step): string => {
    const target = s.link ?? (s.id === 'send-prd' ? `${here}#prd` : '');
    const now = s.state === 'next' ? `<br>${escapeHtml(s.click ?? '')}${target ? ` <a href="${escapeHtml(target)}">${s.id === 'send-prd' ? 'Send it below' : 'Open'}</a>` : ''}` : '';
    const wait = s.waitSeconds ?? 0;
    const why = s.why ? `<br>${escapeHtml(s.why)}${wait ? ` Look again in ${wait < 60 ? `${wait} seconds` : wait < 120 ? 'a minute' : `${Math.round(wait / 60)} minutes`}.` : ''}` : '';
    return `<li data-step="${s.id}" data-state="${s.state}"><span class="step-state">${s.state}</span> <strong>${escapeHtml(s.title)}</strong>${s.state === 'done' || s.state === 'working' ? '' : ` <span class="who">${escapeHtml(whoText(s))}</span>`}${now}${why}</li>`;
  };
  return `<div class="card" id="steps"><h2>${done === steps.length ? 'Set up' : `What is left: ${done} of ${steps.length} done`}</h2><ul class="products steps">${steps.map(row).join('')}</ul></div>`;
}

export function productPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  product: Product;
  error?: string | null;
  prd?: string;
  draft?: DraftRevision | null;
  archieRun?: ArchieRunRecord | null;
  factoryArchie?: boolean;
  /** The portal is pointed at a factory, which knows the fleet's GitHub Apps. */
  repoSetup?: boolean;
  /** Flo can be told about an idea in a chat. */
  ideaChat?: boolean;
  /** Where one GitHub sign-in connects the repos that the product still waits for. */
  connectUrl?: string;
  /** What is left before the work goes on by itself. */
  steps?: Step[] | null;
  /** The "What happens now" box. */
  next?: string;
  /** A PRD is kept, or a map is there: the page does not ask for one on top. */
  hasPrd?: boolean;
}): string {
  const draft = opts.draft
    ? `<div class="card draft">
        <h2>Draft from Archie</h2>
        <p class="draft-runner">Published by ${runnerLabel(opts.draft.runner)}.</p>
        <p>Revision ${opts.draft.revision} is published for the team. ${opts.draft.epics.length} draft epic${opts.draft.epics.length === 1 ? '' : 's'}.</p>
        <p><a href="/ui/products/${escapeHtml(opts.product.productId)}/drafts">Open the draft epics and map</a></p>
        <p><a href="/ui/products/${escapeHtml(opts.product.productId)}/maps">Review, comment, and approve the maps</a></p>
      </div>`
    : '';
  return shell({
    title: opts.product.name,
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `
      <h1>${escapeHtml(opts.product.name)}</h1>
      ${opts.next ? `${opts.next}<script src="/ui/next-box.js"></script>` : ''}
      ${opts.hasPrd ? '' : `<p class="sub">${opts.ideaChat ? 'Tell Flo what you need, or upload a PRD. Archie draws the map from it.' : 'Paste a PRD or choose a file to open a session with Archie. Planning starts here, with Archie.'}</p>`}
      <p class="maps-link"><a href="/ui/products/${escapeHtml(opts.product.productId)}/maps">Open this product's maps list</a></p>
      ${stepsPart(opts.product, opts.steps === undefined ? [] : opts.steps)}
      ${repoNotice(opts.product, opts.repoSetup, opts.connectUrl)}
      ${opts.repoSetup && (opts.product.repos.length || opts.product.reposToProve?.length) ? `<p class="repo-apps"><a href="${escapeHtml(repoSetupPath(opts.product.productId))}">The fleet's GitHub Apps on this product's repo${opts.product.repos.length + (opts.product.reposToProve?.length ?? 0) > 1 ? 's' : ''}</a></p>` : ''}
      ${teamNotice(opts.product)}
      ${protectionNotice(opts.product)}
      ${opts.error ? `<div class="alert" role="alert">${escapeHtml(opts.error)}</div>` : ''}
      ${draft}
      ${archieRunCard(opts.product.productId, opts.archieRun)}
      ${opts.ideaChat ? `<div class="card" id="idea-chat"><h2>Tell Flo your idea</h2>
        <p class="sub">No PRD needed. Flo asks a few questions and writes a short summary. Archie starts when you say it is right.</p>
        <p><a href="/ui/products/${escapeHtml(opts.product.productId)}/chat">Chat with Flo</a></p></div>` : ''}
      <div class="card">
        <h2>Submit a PRD</h2>
        <p class="sub">${opts.factoryArchie ? 'Submitting the PRD starts Archie in the factory with the intent map skill. Archie turns it into an intent map, which is published here as a draft for the team to review.' : 'No factory is configured, so a local stand-in drafts the map. It needs the structured PRD header.'}</p>
        <form method="post" action="/ui/products/${escapeHtml(opts.product.productId)}/prd" enctype="multipart/form-data">
          <p class="hint">Choose a file or paste the text. One of them is enough.</p>
          <label for="prd-file">PRD as a file<input type="file" id="prd-file" name="file" accept="${PRD_FILE_ACCEPT}" aria-describedby="prd-file-hint"></label>
          <p class="hint" id="prd-file-hint">Word (.docx), PowerPoint (.pptx), PDF, .md or .txt, up to 10 MB. Only its text is read: pictures and charts are not. You see what was read after you send it.</p>
          <label for="prd">PRD as text<textarea id="prd" name="prd" placeholder="Paste the PRD here">${escapeHtml(opts.prd ?? '')}</textarea></label>
          <button type="submit">Submit PRD to Archie</button>
        </form>
      </div>
      ${teamCard(opts.product, opts.principal)}`,
  });
}

function mapHref(productId: string, draft: DraftRevision): string {
  return draft.initiative
    ? `/ui/products/${productId}/${draft.runner === 'factory' ? 'maps' : 'drafts/maps'}/initiative`
    : `/ui/products/${productId}/${draft.runner === 'factory' ? 'maps' : 'drafts/maps'}/epic-${draft.maps[0]?.epicNumber ?? 1}`;
}

function draftCards(productId: string, draft: DraftRevision, history: DraftRevision[]): string {
  const epics = draft.epics.map((epic) =>
    `<li><strong>Epic #${epic.number}: ${escapeHtml(epic.title)}</strong><br>${escapeHtml(epic.outcome)} · <a href="/ui/products/${escapeHtml(productId)}/${draft.runner === 'factory' ? 'maps' : 'drafts/maps'}/epic-${epic.number}">Open epic map</a></li>`).join('');
  const revisions = history.map((item) =>
    `<li>Revision ${item.revision} · draft · ${escapeHtml(item.prdTitle)} · published by ${item.runner === 'factory' ? 'Archie in the factory' : 'the local stand-in'}</li>`).join('');
  return `
      <div class="card draft">
        <h2>Draft epics and map</h2>
        <p>${draft.runner === 'factory' ? 'Archie' : 'The local stand-in'} published draft revision ${draft.revision} for the team. Status: draft.</p>
        <p class="draft-runner">Published by ${runnerLabel(draft.runner)}${draft.archieRunId ? ` (run ${escapeHtml(draft.archieRunId)})` : ''}.</p>
        <p><a href="${escapeHtml(mapHref(productId, draft))}">${draft.initiative ? 'Open the draft initiative map' : 'Open the draft epic map'}</a></p>
        <p><a href="/ui/products/${escapeHtml(productId)}/maps">Review, comment, and approve the maps</a></p>
        <ul class="epics">${epics}</ul>
      </div>
      <div class="card">
        <h2>Revision history</h2>
        <ol class="history">${revisions}</ol>
      </div>`;
}

export function archieSessionPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  product: Product;
  session: ArchieSession;
  draft?: DraftRevision | null;
  history?: DraftRevision[];
  archieRun?: ArchieRunRecord | null;
}): string {
  const messages = opts.session.messages.map((m) => {
    if (m.from === 'member') {
      return `<div class="msg member prd-msg">${readablePrdHtml(m.text)}</div>`;
    }
    return `<div class="msg ${m.from}">${escapeHtml(m.text)}</div>`;
  }).join('');
  const run = opts.archieRun;
  const fromThisSession = !run || run.runner !== 'factory' || (run.state === 'succeeded' && run.draftRevision === opts.draft?.revision);
  const draft = opts.draft
    ? (fromThisSession ? '' : '<p class="meta earlier-draft">Earlier draft for this product, from a previous PRD:</p>') + draftCards(opts.product.productId, opts.draft, opts.history ?? [opts.draft])
    : '';
  return shell({
    title: `Archie · ${opts.product.name}`,
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `
      <h1>Session with Archie</h1>
      <p class="meta">${escapeHtml(opts.product.name)} · opened by ${escapeHtml(opts.session.actor)}</p>
      ${opts.archieRun ? `<p class="archie-runner" data-archie-state="${escapeHtml(opts.archieRun.state)}">${opts.archieRun.runner === 'factory' ? `Archie in the factory (${escapeHtml(opts.archieRun.archieAgentId)})` : 'Local stand-in (no factory configured)'} · status: ${escapeHtml(opts.archieRun.state)}</p>` : ''}
      ${opts.archieRun && (opts.archieRun.state === 'queued' || opts.archieRun.state === 'running') ? '<p class="meta"><a href="">Refresh to check Archie\'s run</a></p>' : ''}
      ${opts.session.file ? `<div class="card" id="prd-read"><h2>What was read</h2><p>${escapeHtml(fileSummary(opts.session.file))} Archie gets exactly the text below, and not the file.</p>${opts.session.file.notes.length ? `<ul>${opts.session.file.notes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')}</ul>` : ''}</div>` : ''}
      <section class="chat" aria-label="Session with Archie">
        <div class="chat-head">
          <div>
            <div class="t">Archie</div>
            <div class="role">Architect · PRD intake</div>
          </div>
        </div>
        <div class="log" id="archie-log">${messages}</div>
      </section>
      ${opts.archieRun?.state === 'failed' ? `<p><a href="/ui/products/${escapeHtml(opts.product.productId)}">Back to the product page to submit the PRD again</a></p>` : ''}
      ${draft}`,
  });
}

export function draftPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  product: Product;
  draft: DraftRevision;
  history: DraftRevision[];
}): string {
  return shell({
    title: `Draft · ${opts.product.name}`,
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `
      <h1>Draft epics and map</h1>
      <p class="sub">${escapeHtml(opts.product.name)} · published by Archie for the product team.</p>
      ${draftCards(opts.product.productId, opts.draft, opts.history)}`,
  });
}

export function intakeForbiddenPage(opts: { company: string; principal: string; isAdmin: boolean }): string {
  return shell({
    title: 'Product not available',
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: '<h1>Product not available</h1><div class="alert" role="alert">Only a member of this product team can open it.</div>',
  });
}
