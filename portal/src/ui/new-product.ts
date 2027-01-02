// The one page that makes a product (docs/guided-setup.md, "One page makes a product"): a form and one button.
// What it does is in new-product.js.

import { PRD_FILE_ACCEPT } from '../intake/prd-file.ts';
import { escapeHtml } from './html.ts';
import { shell } from './intake.ts';

const STYLE = `<style>
  .np input[type=text],.np select,.np textarea{display:block;width:100%;margin:.3rem 0 0;background:#071422;border:1px solid rgba(56,189,248,.35);border-radius:10px;padding:10px 14px;color:#fff;font:inherit}
  .np textarea{min-height:120px}
  .np input:focus-visible,.np select:focus-visible,.np textarea:focus-visible,.np button:focus-visible{outline:2px solid #fbbf24;outline-offset:2px}
  .np input[type=file]{display:block;max-width:100%;margin:.4rem 0}
  .np fieldset{border:0;margin:1.2rem 0 0;padding:0;min-width:0}
  .np legend{font-weight:600;color:#bfe9e3;padding:0}
  .np .choice{display:flex;gap:10px;align-items:center;margin:.4rem 0 0;font-weight:400;color:inherit}
  .np .choice input{display:inline;width:auto;margin:0;flex:none}
  .np .hint{color:#a9cbd6;font-size:14px;margin:.35rem 0 0;overflow-wrap:anywhere}
  .np .err{color:#ffb59a;font-size:14px;margin:.35rem 0 0}
  .np .err:empty{display:none}
  .np button.link{background:none;border:0;padding:0;margin:0 0 0 6px;color:#7fe3d6;font:inherit;text-decoration:underline;cursor:pointer}
  .np button:disabled{opacity:.6;cursor:default}
  [hidden]{display:none!important}
</style>`;

const SCRIPT = '<script src="/ui/new-product.js"></script>';

export function newProductPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  /** The organization new repos are made in, or '' when fleet setup has none. */
  org: string;
  /** Why no new repo can be made, or ''. */
  noNewRepo?: string;
  /** Above the form, as HTML. */
  notice?: string;
  name?: string;
  scopeId?: string;
}): string {
  const me = escapeHtml(opts.principal);
  // The others are read when "Change" is pressed (new-product.js), so the page itself names nobody else.
  const pick = (id: string, label: string) => `<label for="${id}">${label}</label><select id="${id}"><option value="${me}">${me}</option></select>`;
  const noNew = opts.noNewRepo ?? '';
  // The script tag is added after it, so that no value of the page stands in a template that holds a script.
  const content = `${STYLE}
<h1>New product</h1>
${opts.notice ?? ''}
<form id="new-product" class="card np" novalidate data-org="${escapeHtml(opts.org)}" data-me="${me}">
  <label for="name">Product name</label>
  <input type="text" id="name" maxlength="80" autocomplete="off" required value="${escapeHtml(opts.name ?? '')}" aria-describedby="name-err">
  <p class="err" id="name-err" role="alert"></p>
  <p class="hint" id="repo-line">Repo: <span id="repo-name">${escapeHtml(opts.org)}/</span><button type="button" class="link" id="change-id">Change</button></p>
  <div id="id-field" hidden><label for="scope">Short name</label><input type="text" id="scope" maxlength="63" autocomplete="off" value="${escapeHtml(opts.scopeId ?? '')}" aria-describedby="id-err"></div>
  <p class="err" id="id-err" role="alert"></p>
  <fieldset><legend>Code</legend>
    <label class="choice"><input type="radio" name="kind" value="new"${noNew ? ' disabled' : ' checked'}> A new repo</label>
    <label class="choice"><input type="radio" name="kind" value="existing"${noNew ? ' checked' : ''}> A repo we already have</label>
  </fieldset>
  <p class="err" id="kind-err" role="alert">${escapeHtml(noNew)}</p>
  <div id="repo-field"${noNew ? '' : ' hidden'}><label for="repo">Repo (owner/name)</label><input type="text" id="repo" autocomplete="off" spellcheck="false" value="${opts.org ? `${escapeHtml(opts.org)}/` : ''}" aria-describedby="repo-err"></div>
  <p class="err" id="repo-err" role="alert"></p>
  <fieldset><legend>What should it do?</legend>
    <label class="hint" for="prd-file">A PRD file (Word, PowerPoint, PDF, .md or .txt, up to 10 MB)</label>
    <input type="file" id="prd-file" accept="${PRD_FILE_ACCEPT}">
    <label class="hint" for="prd">or type it</label>
    <textarea id="prd" aria-describedby="prd-err"></textarea>
    <p class="hint">You can add this later.</p>
  </fieldset>
  <p class="err" id="prd-err" role="alert"></p>
  <p id="team-line"><span id="team-words">You are the tech lead and the product manager.</span><button type="button" class="link" id="change-team">Change</button></p>
  <div id="team-fields" hidden>${pick('tech-lead', 'Tech lead')}${pick('pm', 'Product manager')}<p class="hint">Only people who have signed in to the portal are listed.</p></div>
  <p class="err" id="team-err" role="alert"></p>
  <button type="submit" id="create">Create product</button>
  <p class="err" id="form-err" role="alert"></p>
</form>
`;
  return shell({
    title: 'New product',
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: content + SCRIPT,
  });
}
