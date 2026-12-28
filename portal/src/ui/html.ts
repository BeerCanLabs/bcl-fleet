// HTML helpers and portal pages for admin settings and brand-new product setup.
// Pages show the saved company wordmark. No secrets are rendered.

import { type AdminSettingsRecord } from '../admin/store.ts';
import { type FleetAdminSettings, wordmarkText } from '../admin/schema.ts';
import { type NewProductPlan } from '../admin/plan.ts';

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function wordmarkHtml(companyName: string): string {
  const name = companyName.trim();
  if (!name) return '<a class="wordmark" href="/">Product portal</a>';
  return `<a class="wordmark" href="/"><span class="co">${escapeHtml(name)}</span><span class="sep" aria-hidden="true">|</span><span class="portal">Product portal</span></a>`;
}

const PAGE_CSS = `
  body { font: 15px/1.4 system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; color: #122; }
  header.top { display: flex; flex-wrap: wrap; gap: 12px 20px; align-items: baseline; margin-bottom: 1.5rem; }
  .wordmark { font-weight: 700; font-size: 18px; color: #122; text-decoration: none; }
  .wordmark .sep { font-weight: 400; color: #789; margin: 0 .4rem; }
  .wordmark .portal { font-weight: 500; font-size: 16px; color: #456; }
  nav a { margin-right: 1rem; }
  label { display: block; margin-top: 1rem; font-weight: 600; }
  .hint { display: block; font-weight: 400; color: #555; margin-top: .2rem; }
  input, select { width: 100%; padding: .4rem; font: inherit; box-sizing: border-box; }
  fieldset { margin-top: 1.5rem; border: 1px solid #ccd; padding: 0 1rem 1rem; }
  legend { font-weight: 700; padding: 0 .3rem; }
  button { margin-top: 1.5rem; padding: .5rem 1rem; font: inherit; }
  .notice { background: #e8f6ec; color: #0a7d32; padding: .6rem .8rem; }
  .alert { background: #fdecee; color: #b00020; padding: .6rem .8rem; }
  .plan { white-space: pre-wrap; background: #f4f7f8; padding: .8rem; }
`;

function shell(opts: { title: string; company: string; isAdmin: boolean; body: string }): string {
  const brand = wordmarkText(opts.company);
  const pageTitle = opts.title === brand ? brand : `${opts.title} · ${brand}`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)}</title>
  <style>${PAGE_CSS}</style>
</head>
<body>
  <header class="top">
    ${wordmarkHtml(opts.company)}
    <nav>
      <a href="/">Register</a>
      <a href="/ui/products">Products</a>
      <a href="/ui/setup/product">Set up a product</a>
      ${opts.isAdmin ? '<a href="/ui/admin/settings">Fleet admin</a>' : ''}
    </nav>
  </header>
  ${opts.body}
</body>
</html>
`;
}

function fieldValue(settings: FleetAdminSettings, key: string): string {
  const [a, b] = key.split('.');
  if (!b) return String((settings as unknown as Record<string, unknown>)[a!] ?? '');
  const group = (settings as unknown as Record<string, Record<string, unknown>>)[a!];
  const v = group?.[b];
  return Array.isArray(v) ? v.join(', ') : String(v ?? '');
}

interface Field {
  key: string;
  label: string;
  hint?: string;
  options?: string[];
}

const SETTINGS_FIELDS: Field[] = [
  { key: 'company_name', label: 'Company name', hint: 'Shown as plain text at the top of every portal page. Leave empty to show "Product portal".' },
  { key: 'cloud.target', label: 'Cloud target', hint: 'aws or gcp. Names only; never keys or account secrets.' },
  { key: 'cloud.region', label: 'Cloud region', hint: 'Default region for new products, for example us-east-1.' },
  { key: 'cloud.environment', label: 'Cloud environment', hint: 'Default environment name for new products, for example devspace.' },
  { key: 'new_product.github_org', label: 'GitHub organization for new repos', hint: 'New products\' repos are created here, for example acme.' },
  { key: 'new_product.repo_name_rule', label: 'Repo naming rule', hint: 'Use {scope_id} and {name}. Example: {scope_id} or app-{scope_id}.' },
  { key: 'new_product.repo_visibility', label: 'Repo visibility', options: ['', 'private', 'internal', 'public'] },
  { key: 'new_product.repo_template', label: 'Template repo (optional)', hint: 'owner/name of a template repository to copy. Empty: an empty repo.' },
  { key: 'new_product.base_branch', label: 'Base branch', hint: 'Written into sdlc.yaml. Empty: the new repo\'s default branch.' },
  { key: 'new_product.required_checks', label: 'Required checks', hint: 'Comma-separated CI check names written into a new sdlc.yaml.' },
  { key: 'new_product.backlog_tool', label: 'Board tool', options: ['', 'github', 'jira'] },
  { key: 'new_product.board_title_rule', label: 'Board naming rule', hint: 'Use {scope_id} and {name}. Example: {name} board.' },
  { key: 'new_product.board_columns', label: 'Board columns', hint: 'Comma-separated Status columns, in order. Example: Backlog, Ready, In progress, In review, Done.' },
  { key: 'new_product.board_template_project', label: 'Board to copy (optional, GitHub)', hint: 'org/projects/number of a GitHub Projects board to copy instead of building columns.' },
  { key: 'new_product.jira_project_key_rule', label: 'Jira project key rule (Jira only)', hint: 'Use {SCOPE} for the ID in capitals without dashes.' },
];

function renderField(settings: FleetAdminSettings, f: Field): string {
  const val = fieldValue(settings, f.key);
  const input = f.options
    ? `<select id="${escapeHtml(f.key)}" name="${escapeHtml(f.key)}">${f.options.map((o) => `<option value="${escapeHtml(o)}"${o === val ? ' selected' : ''}>${escapeHtml(o || '(not set)')}</option>`).join('')}</select>`
    : `<input id="${escapeHtml(f.key)}" name="${escapeHtml(f.key)}" value="${escapeHtml(val)}">`;
  return `<label for="${escapeHtml(f.key)}">${escapeHtml(f.label)}${f.hint ? `<span class="hint">${escapeHtml(f.hint)}</span>` : ''}</label>${input}`;
}

export function adminSettingsPage(opts: {
  settings: FleetAdminSettings | AdminSettingsRecord;
  notice?: string | null;
  error?: string | null;
  isAdmin?: boolean;
}): string {
  const s = opts.settings;
  const updated = 'updated' in s ? s.updated : null;
  const company = s.company_name;
  const body = `
  <h1>Fleet admin settings</h1>
  <p>Company name, cloud defaults, and the GitHub and board rules used when someone sets up a brand-new product. Names and rules only; never secrets.</p>
  ${opts.notice ? `<div class="notice">${escapeHtml(opts.notice)}</div>` : ''}
  ${opts.error ? `<div class="alert" role="alert">${escapeHtml(opts.error)}</div>` : ''}
  <form method="post" action="/ui/admin/settings">
    ${renderField(s, SETTINGS_FIELDS[0]!)}
    <fieldset><legend>Cloud</legend>${SETTINGS_FIELDS.filter((f) => f.key.startsWith('cloud.')).map((f) => renderField(s, f)).join('')}</fieldset>
    <fieldset><legend>New product repo</legend>${SETTINGS_FIELDS.filter((f) => f.key.startsWith('new_product.') && ['github_org', 'repo_name_rule', 'repo_visibility', 'repo_template', 'base_branch', 'required_checks'].includes(f.key.split('.')[1]!)).map((f) => renderField(s, f)).join('')}</fieldset>
    <fieldset><legend>New product board</legend>${SETTINGS_FIELDS.filter((f) => f.key.startsWith('new_product.') && ['backlog_tool', 'board_title_rule', 'board_columns', 'board_template_project', 'jira_project_key_rule'].includes(f.key.split('.')[1]!)).map((f) => renderField(s, f)).join('')}</fieldset>
    <p><button type="submit">Save settings</button></p>
    ${updated ? `<p class="hint">Last changed by ${escapeHtml(updated.by)} at ${escapeHtml(updated.at)}</p>` : ''}
  </form>`;
  return shell({ title: 'Fleet admin settings', company, isAdmin: opts.isAdmin ?? true, body });
}

export function setupPage(opts: {
  company: string;
  isAdmin: boolean;
  name: string;
  plan: NewProductPlan | null;
}): string {
  const missing = opts.plan && !opts.plan.configured
    ? `<div class="alert" role="alert"><p>${escapeHtml(opts.plan.message)}</p><ul>${opts.plan.missing.map((m) => `<li>${escapeHtml(m.label)}</li>`).join('')}</ul>${opts.isAdmin ? '<p><a href="/ui/admin/settings">Open fleet admin settings</a></p>' : ''}</div>`
    : '';
  const ready = opts.plan && opts.plan.configured
    ? `<div class="notice">New-product plan from the saved admin settings</div>
       <div class="plan">Company: ${escapeHtml(opts.plan.company_name)}
Cloud: ${escapeHtml(opts.plan.cloud.target)} / ${escapeHtml(opts.plan.cloud.region)} / ${escapeHtml(opts.plan.cloud.environment)}
Repo: ${escapeHtml(opts.plan.repo)} (${escapeHtml(opts.plan.visibility)})
Board: ${escapeHtml(opts.plan.boardDescription)}</div>`
    : '';
  const body = `
  <h1>Set up a brand-new product</h1>
  <p>The portal uses the fleet admin settings to plan the repo, board and cloud defaults. If a setting is missing, it is named here.</p>
  <form method="get" action="/ui/setup/product">
    <label for="name">Product name<span class="hint">Used with the saved repo and board naming rules.</span></label>
    <input id="name" name="name" value="${escapeHtml(opts.name)}" required minlength="2">
    <p><button type="submit">Show new-product plan</button></p>
  </form>
  ${missing}
  ${ready}`;
  return shell({ title: 'Set up a product', company: opts.company, isAdmin: opts.isAdmin, body });
}

export function forbiddenPage(company: string): string {
  return shell({
    title: 'Fleet admins only',
    company,
    isAdmin: false,
    body: '<h1>Fleet admins only</h1><div class="alert" role="alert">Only a fleet admin can see or change these settings.</div>',
  });
}

export function tooManyRequestsPage(company: string, message: string): string {
  return shell({
    title: 'Try again later',
    company,
    isAdmin: false,
    body: `<h1>Try again later</h1><div class="alert" role="alert">${escapeHtml(message)}</div>`,
  });
}

/** Insert the saved wordmark and setup links into the registration page. */
export function withPortalChrome(html: string, company: string, isAdmin: boolean): string {
  const chrome = `<header class="top" style="display:flex;flex-wrap:wrap;gap:12px 20px;align-items:baseline;margin-bottom:1.5rem">
    ${wordmarkHtml(company)}
    <nav>
      <a href="/">Register</a>
      <a href="/ui/products">Products</a>
      <a href="/ui/setup/product">Set up a product</a>
      ${isAdmin ? '<a href="/ui/admin/settings">Fleet admin</a>' : ''}
    </nav>
  </header>`;
  const titled = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(wordmarkText(company))}: register a product</title>`);
  return titled.replace('<body>', `<body>\n  ${chrome}`);
}
