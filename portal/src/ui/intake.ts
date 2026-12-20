// Signed-in product pages for pasting a PRD and opening a session with Archie.

import { escapeHtml, wordmarkHtml } from './html.ts';
import type { Product } from '../registry/product.ts';
import type { ArchieSession } from '../intake/store.ts';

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
  ul.products{list-style:none;margin:0;padding:0}
  ul.products li{padding:12px 0;border-bottom:1px solid rgba(56,189,248,.12)}
  ul.products li:last-child{border-bottom:0}
  label{display:block;margin-top:1rem;font-weight:600;color:#bfe9e3}
  textarea{width:100%;min-height:280px;margin-top:.4rem;background:#071422;border:1px solid rgba(56,189,248,.22);border-radius:10px;padding:12px 14px;color:#fff;font:14px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  textarea:focus{outline:2px solid #14b8a6;border-color:transparent}
  button{margin-top:1.25rem;background:#14b8a6;color:#04131c;border:0;border-radius:12px;padding:12px 22px;font:inherit;font-weight:700;cursor:pointer}
  .alert{background:rgba(176,0,32,.18);color:#ffb4c0;padding:.7rem .9rem;border-radius:10px;margin:0 0 16px}
  .chat{display:flex;flex-direction:column;min-height:520px;background:rgba(7, 20, 36, 0.86);border:1px solid rgba(56, 189, 248, 0.22);border-radius:20px;overflow:hidden}
  .chat-head{display:flex;align-items:center;gap:12px;padding:14px 18px;background:rgba(8,28,44,.72);border-bottom:1px solid rgba(56,189,248,.18)}
  .chat-head .t{font-weight:700;color:#fff}
  .chat-head .role{color:#9fd4cc;font-size:13px}
  .log{flex:1;padding:18px;display:flex;flex-direction:column;gap:10px}
  .msg{max-width:92%;padding:12px 14px;border-radius:14px;white-space:pre-wrap}
  .msg.member{align-self:flex-end;background:#12344a;color:#e8f1f5}
  .msg.archie{align-self:flex-start;background:#0f3d38;color:#e8f1f5}
  .meta{color:#8fb3c2;font-size:13px;margin:0 0 16px}
`;

function shell(opts: { title: string; company: string; principal: string; isAdmin: boolean; body: string }): string {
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
      <a href="/ui/setup">Set up a product</a>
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
    body: `<h1>Your products</h1><p class="sub">Open a registered product to paste a PRD and meet Archie.</p><div class="card">${items}</div>`,
  });
}

export function productPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  product: Product;
  error?: string | null;
  prd?: string;
}): string {
  return shell({
    title: opts.product.name,
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `
      <h1>${escapeHtml(opts.product.name)}</h1>
      <p class="sub">Paste a PRD to open a session with Archie. Planning starts here, with Archie.</p>
      ${opts.error ? `<div class="alert" role="alert">${escapeHtml(opts.error)}</div>` : ''}
      <div class="card">
        <h2>Submit a PRD</h2>
        <form method="post" action="/ui/products/${escapeHtml(opts.product.productId)}/prd">
          <label for="prd">PRD<textarea id="prd" name="prd" required placeholder="Paste the PRD here">${escapeHtml(opts.prd ?? '')}</textarea></label>
          <button type="submit">Submit PRD to Archie</button>
        </form>
      </div>`,
  });
}

export function archieSessionPage(opts: {
  company: string;
  principal: string;
  isAdmin: boolean;
  product: Product;
  session: ArchieSession;
}): string {
  const messages = opts.session.messages.map((m) =>
    `<div class="msg ${m.from}">${escapeHtml(m.text)}</div>`).join('');
  return shell({
    title: `Archie · ${opts.product.name}`,
    company: opts.company,
    principal: opts.principal,
    isAdmin: opts.isAdmin,
    body: `
      <h1>Session with Archie</h1>
      <p class="meta">${escapeHtml(opts.product.name)} · opened by ${escapeHtml(opts.session.actor)}</p>
      <section class="chat" aria-label="Session with Archie">
        <div class="chat-head">
          <div>
            <div class="t">Archie</div>
            <div class="role">Architect · PRD intake</div>
          </div>
        </div>
        <div class="log" id="archie-log">${messages}</div>
      </section>`,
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
