// Guided fleet configuration in Flo's chat asks only what the fleet can't decide, shows the fleet's defaults in plain
// words under Advanced options, proposes the drafting table, and ends with honest next steps (docs/guided-setup.md,
// "Fleet configuration questions", "Fleet defaults and Advanced options", "Readiness next steps").
// The chat client runs here against the real portal, in a small fake DOM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addressRange, readEnvironment } from '../../thanos/src/record.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { type FlowRunRecord, InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import type { FlowRunner } from '../src/setup/flow-run.ts';

// ---------------------------------------------------------------- a fake DOM, just enough for flow-client.js

class El {
  tagName: string;
  className = '';
  children: El[] = [];
  parent: El | null = null;
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(ev: unknown) => unknown>> = {};
  style: Record<string, string> = {};
  hidden = false; disabled = false; open = false;
  id = ''; type = ''; value = ''; htmlFor = ''; placeholder = ''; maxLength = 0; scrollTop = 0; scrollHeight = 0;
  private text = '';
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (c: string) => { if (!names().includes(c)) this.className = [...names(), c].join(' '); },
      remove: (c: string) => { this.className = names().filter((n) => n !== c).join(' '); },
      toggle: (c: string, on?: boolean) => { const want = on ?? !names().includes(c); if (want) this.classList.add(c); else this.classList.remove(c); },
      contains: (c: string) => names().includes(c),
    };
  }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.text = String(v); this.children = []; }
  get childNodes(): unknown[] { return this.text ? [null, ...this.children] : this.children; }
  appendChild(c: El) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((x) => x !== this); this.parent = null; }
  setAttribute(k: string, v: string) { this.attrs[k] = String(v); }
  getAttribute(k: string) { return this.attrs[k] ?? null; }
  addEventListener(t: string, fn: (ev: unknown) => unknown) { (this.listeners[t] ??= []).push(fn); }
  dispatch(t: string) { for (const fn of this.listeners[t] ?? []) fn({ currentTarget: this, preventDefault() {} }); }
  click() { this.dispatch('click'); }
  submitted = false;
  submit() { this.submitted = true; }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  matches(sel: string): boolean {
    const m = /^([a-z]*)((?:\.[\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/i.exec(sel.trim());
    if (!m) throw new Error('unsupported selector ' + sel);
    if (m[1] && this.tagName !== m[1].toUpperCase()) return false;
    for (const c of (m[2] ?? '').split('.').filter(Boolean)) if (!this.classList.contains(c)) return false;
    for (const a of (m[3] ?? '').matchAll(/\[([\w-]+)="([^"]*)"\]/g)) if (this.attrs[a[1]!] !== a[2]) return false;
    return true;
  }
  querySelectorAll(sel: string) { return this.all().filter((e) => e.matches(sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
}

function page(mode: 'fleet' | 'product' | 'idea' = 'fleet', product = '') {
  const root = new El('body');
  root.setAttribute('data-mode', mode);
  root.setAttribute('data-product', product);
  const add = (parent: El, tag: string, id: string) => { const e = new El(tag); e.id = id; parent.appendChild(e); return e; };
  for (const [tag, id] of [['div', 'flow-log'], ['div', 'who'], ['div', 'flow-bar'], ['div', 'flow-step'], ['a', 'wordmark']] as const) add(root, tag, id);
  const answers = add(root, 'div', 'flow-answers');
  add(answers, 'div', 'flow-chips');
  // Each screen has only its own checklist, as setup.html is served.
  if (mode === 'fleet') {
    const card = add(root, 'div', 'fleet-card');
    for (const id of ['fleet-config', 'draft', 'agents', 'finley', 'github-apps', 'github-org', 'thanos', 'tessa']) { const li = new El('li'); li.setAttribute('data-fleet', id); card.appendChild(li); }
  } else {
    for (const id of mode === 'idea' ? ['told', 'confirmed', 'drawn'] : ['kind', 'name', 'code', 'people']) { const li = new El('li'); li.setAttribute('data-check', id); root.appendChild(li); }
  }
  const document = {
    body: root,
    getElementById: (id: string) => root.all().find((e) => e.id === id) ?? null,
    createElement: (tag: string) => new El(tag),
    createTextNode: (t: string) => { const e = new El('#text'); e.textContent = t; return e; },
    querySelector: (s: string) => root.querySelector(s),
    querySelectorAll: (s: string) => root.querySelectorAll(s),
  };
  return { root, document, log: document.getElementById('flow-log')!, chips: document.getElementById('flow-chips')!, answers };
}

// ---------------------------------------------------------------- the portal and the chat

type OrgItem = { id: string; label: string; state: string; detail: string };
async function startChat(opts: { products?: boolean; saved?: Record<string, unknown>; stored?: (settings: unknown) => unknown; orgAccess?: (org: string) => OrgItem; repoCheck?: object; githubApps?: () => unknown; fleetBudget?: (method: string, body: unknown) => { status: number; body: unknown }; mode?: 'fleet' | 'product' | 'idea'; product?: string; admin?: boolean; search?: string; storedRaw?: Record<string, string>; flowRunner?: FlowRunner; flowRun?: () => Omit<FlowRunRecord, 'startedBy'>; registry?: InMemoryProductRegistry; testProduct?: (body: Record<string, unknown>) => Record<string, unknown>; timers?: Array<() => unknown>; intercept?: (path: string, init: RequestInit, response: Response) => Promise<Response> | Response } = {}) {
  const registry = opts.registry ?? new InMemoryProductRegistry();
  const settings = new InMemoryAdminSettingsStore();
  if (opts.saved) await settings.put(opts.saved as never, 'user:admin');
  if (opts.products) await registry.register({ name: 'Widget Shop', repos: ['acme/widget-shop'], techLead: 'user:admin', pm: 'user:admin', owner: 'user:admin' }, 1);
  const server = createPortal({
    registry, configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', isAdmin: () => opts.admin ?? true,
    ...(opts.flowRunner ? { flowRunner: opts.flowRunner } : {}),
    ...(opts.flowRun ? { flowRunner: { start: async (input) => {
      const run = { ...opts.flowRun!(), startedBy: input.authorization.principal };
      await registry.recordFlowRun(input.product.productId, run); // as every runner does
      return run;
    } } } : {}),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const login = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal: 'user:admin', returnTo: '/ui/setup' }), redirect: 'manual',
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  let pending = 0;
  const calls: string[] = [];
  const bodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  const pageFetch = async (path: string, init: RequestInit = {}) => {
    pending += 1;
    if (init.body) bodies.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (path === '/portal-api/repo-check') {
      pending -= 1; // no real GitHub
      return new Response(JSON.stringify(opts.repoCheck ?? { verdict: 'ok', summary: 'All apps can work in it.', apps: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    calls.push(`${init.method ?? 'GET'} ${path}`);
    const org = /^\/portal-api\/github-org-access\?org=(.*)$/.exec(path);
    if (org && opts.orgAccess) {
      pending -= 1;
      const name = decodeURIComponent(org[1]!);
      return new Response(JSON.stringify({ org: name, item: opts.orgAccess(name) }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/portal-api/fleet-budget' && opts.fleetBudget) {
      pending -= 1;
      const a = opts.fleetBudget(init.method ?? 'GET', init.body ? JSON.parse(String(init.body)) : undefined);
      return new Response(JSON.stringify(a.body), { status: a.status, headers: { 'content-type': 'application/json' } });
    }
    if (path === '/portal-api/github-apps' && opts.githubApps) {
      pending -= 1;
      return new Response(JSON.stringify(opts.githubApps()), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    try {
      const res = await fetch(base + path, { ...init, redirect: 'manual', headers: { ...(init.headers as Record<string, string>), cookie } });
      // The request is not over before its body is here: a compressed one arrives a little after its headers.
      const body = await res.arrayBuffer();
      const result = opts.testProduct && path === '/portal-api/fleet-test-product' && res.ok ? Response.json(opts.testProduct(JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>), { status: res.status }) : new Response(body.byteLength ? body : null, { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? '' } });
      if (opts.intercept) return await opts.intercept(path, init, result);
      return result;
    } finally { pending -= 1; }
  };
  const store = new Map<string, string>(Object.entries(opts.storedRaw ?? {}));
  if (opts.stored) {
    const ctx = await (await fetch(base + '/portal-api/guided-setup', { headers: { cookie } })).json() as { settings: unknown };
    store.set('portal-setup:user:admin', JSON.stringify(opts.stored(ctx.settings)));
  }
  const sessionStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } };
  const p = page(opts.mode, opts.product);
  const src = await readFile(new URL('../src/ui/flow-client.js', import.meta.url), 'utf8');
  const location: { search: string; href?: string } = { search: opts.search ?? '' };
  const win = opts.timers ? { setTimeout: (f: () => unknown) => { opts.timers!.push(f); return 0; } } : undefined;
  new Function('document', 'sessionStorage', 'location', 'fetch', 'window', src)(p.document, sessionStorage, location, pageFetch, win);

  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 5));
      if (pending === 0) { await new Promise((r) => setTimeout(r, 10)); if (pending === 0) return; }
    }
    throw new Error('the chat did not settle');
  };
  const chipEls = () => p.chips.children;
  const chipLabels = () => chipEls().map((c) => c.textContent);
  const messages = () => p.log.children.filter((c) => c.classList.contains('flow') && !c.classList.contains('recap')).map((c) => c.textContent);
  const lastSaid = () => messages()[messages().length - 1] ?? '';
  const click = async (label: string | RegExp) => {
    const c = chipEls().find((x) => (typeof label === 'string' ? x.textContent === label : label.test(x.textContent)));
    assert.ok(c, `chip ${label} among: ${chipLabels().join(' | ')}`);
    c.click();
    await settle();
  };
  const form = () => p.answers.querySelector('form.nameform');
  const fill = async (value: string) => {
    const f = form();
    assert.ok(f, 'a name field is shown');
    f.querySelector('input')!.value = value;
    f.dispatch('submit');
    await settle();
    const err = f.parent ? f.querySelector('div.err') : null;
    return err && !err.hidden ? err.textContent : '';
  };
  const recap = () => p.log.querySelectorAll('div.recap').filter((c) => c.querySelector('button.save') || c.querySelector('ul.status')).pop()!;
  await settle();
  return { server, base, cookie, store, settings, registry, bodies, p, calls, location, chipLabels, chipEls, messages, lastSaid, click, fill, recap, settle, close: () => server.close() };
}

test('the fleet chat asks only what the fleet can\'t decide, shows its defaults in plain words, and leads to the next setup step', async () => {
  const c = await startChat();
  try {
    assert.match(c.lastSaid(), /What is the company's name\?/);
    assert.equal(await c.fill('Acme'), '');
    assert.match(c.lastSaid(), /Which cloud/);
    await c.click('AWS');
    assert.match(c.lastSaid(), /Which region/);
    await c.click('us-east-1');
    assert.match(c.lastSaid(), /In which GitHub organization/);
    assert.equal(await c.fill('acme'), '');
    // The org is checked through the factory; with no factory, access is not claimed.
    assert.ok(c.calls.includes('GET /portal-api/github-org-access?org=acme'), c.calls.join('\n'));
    assert.ok(c.messages().some((m) => /I can't confirm that the fleet can reach acme yet: this portal is not pointed at a factory/.test(m)), c.messages().join('\n'));
    // The company's own rule: both answers are offered alike, and none is suggested.
    assert.match(c.lastSaid(), /^Who at your company may create product repos\?/);
    assert.deepEqual(c.chipLabels(), ['Any product team', 'Fleet admins only']);
    assert.ok(c.chipEls().every((x) => x.className === 'chip'), 'neither answer is marked');
    assert.doesNotMatch(c.lastSaid(), /recommend|suggest/i);
    await c.click('Any product team');
    assert.match(c.lastSaid(), /Where does a new product's backlog live\?/);
    await c.click('GitHub Projects');
    // DRAFT is required: the chat never asks whether the company uses it, only for the drafting table.
    assert.equal(c.lastSaid(), "DRAFT keeps the company's architecture work in a repo called the drafting table. I suggest acme/acme-drafting-table. If DRAFT is already installed in another repo, name that one instead.");
    assert.equal(c.chipLabels()[0], 'Use "acme/acme-drafting-table"');
    assert.ok(c.chipEls()[0]!.classList.contains('primary'));
    assert.ok(!c.chipLabels().some((l) => /No DRAFT/.test(l)), c.chipLabels().join(' | '));
    await c.click('Use "acme/acme-drafting-table"');
    assert.equal(c.lastSaid(), 'Is DRAFT already installed in acme/acme-drafting-table?');
    await c.click('No, set DRAFT up there');
    // The approval for everything Thanos creates and deploys: both answers are offered alike, and none is suggested.
    assert.match(c.lastSaid(), /^Let Thanos create and deploy\? Yes is your approval for him to create cloud infrastructure, deploy, and create or recreate the CI\/CD job/);
    assert.deepEqual(c.chipLabels(), ['Yes, Thanos may create and deploy', 'No, Thanos creates and deploys nothing']);
    assert.ok(c.chipEls().every((x) => x.className === 'chip'), 'neither answer is marked');
    assert.doesNotMatch(c.lastSaid(), /recommend|suggest/i);
    await c.click('Yes, Thanos may create and deploy');

    const all = c.p.log.textContent;
    for (const never of [/Does this company use DRAFT/, /No DRAFT/, /How should new repos be named/, /start from a template/, /Which CI checks/, /How should a new product's board be named/,
      /Which columns should a new board have/, /copied from an existing board/, /default environment name/, /A repo is owner\/name/]) {
      assert.doesNotMatch(all, never);
    }
    const card = c.recap();
    const text = card.textContent;
    assert.match(text, /acme\/acme-drafting-table \(new: DRAFT is set up there\)/);
    assert.match(text, /Repos are named after the product ID, e.g\. widget-shop/);
    assert.match(text, /New repos start empty/);
    assert.match(text, /No extra required checks\. The fleet's own merge gate still applies: Rev's review, the jury's tally, and whatever CI the repo runs\./);
    assert.match(text, /Boards are named after the product, e.g\. "Widget Shop"/);
    assert.match(text, /Backlog, Ready, In progress, In review, Done/);
    assert.match(text, /Copy columns and fields from an existing board \(optional\)/);
    assert.match(text, /New products use the dev environment/);
    assert.doesNotMatch(c.p.log.textContent, /\{scope_id\}|\{name\}|\{SCOPE\}/, 'no raw rule string is shown');
    const adv = card.querySelector('details.advanced')!;
    assert.ok(adv, 'the recap has Advanced options');
    assert.equal(adv.open, false, 'collapsed by default');
    assert.equal(adv.querySelector('summary')!.textContent, 'Advanced options');
    assert.match(adv.textContent, /New repos start empty/, 'the template default is only under Advanced options');
    const main = card.children.find((x) => x.tagName === 'DL')!;
    assert.doesNotMatch(main.textContent, /New repos start empty|Repos are named/);

    // An advanced option is changed with the same question UI, reached from the recap.
    adv.querySelector('button[data-change="repoRule"]')!.click();
    await c.settle();
    assert.match(c.lastSaid(), /How should new repos be named\?/);
    assert.ok(c.chipLabels().every((l) => !/\{/.test(l)), c.chipLabels().join(' | '));
    await c.click(/"app-" in front/);
    const card2 = c.recap();
    assert.equal(card2.querySelector('details.advanced')!.open, true, 'back at the recap with Advanced options open');
    assert.match(card2.textContent, /Repos are named after the product ID with "app-" in front, e.g\. app-widget-shop/);

    card2.querySelector('button.save')!.click();
    await c.settle();
    const saved = await c.settings.get();
    assert.equal(saved.company_name, 'Acme');
    assert.equal(saved.new_product.github_org, 'acme');
    assert.equal(saved.new_product.repo_name_rule, 'app-{scope_id}');
    assert.deepEqual([saved.repo_creation.who, saved.repo_creation.answered_by], ['any-product-team', 'user:admin']);
    assert.ok(Date.parse(saved.repo_creation.answered_at));
    assert.deepEqual([saved.thanos.deploys, saved.thanos.answered_by], ['yes', 'user:admin']);
    assert.ok(Date.parse(saved.thanos.answered_at));
    // A setting equal to its fleet default is saved empty, so a later change to the defaults reaches this fleet;
    // the server fills it on read.
    assert.equal(saved.cloud.environment, '');
    assert.equal(saved.new_product.repo_visibility, '');
    assert.deepEqual(saved.new_product.board_columns, []);
    assert.equal(saved.new_product.board_title_rule, '');
    assert.deepEqual(saved.new_product.required_checks, []);
    // Saying DRAFT is not installed in the proposed drafting table records want-to-adopt.
    assert.deepEqual(saved.draft, { answer: 'want-to-adopt', drafting_table: 'acme/acme-drafting-table' });

    // Readiness: plain detail text, and chips that lead to the next setup step.
    const read = await (await fetch(c.base + '/portal-api/fleet-settings', { headers: { cookie: c.cookie } })).json() as { settings: { cloud: { environment: string }; new_product: { board_columns: string[]; repo_name_rule: string } } };
    assert.equal(read.settings.cloud.environment, 'dev');
    assert.deepEqual(read.settings.new_product.board_columns, ['Backlog', 'Ready', 'In progress', 'In review', 'Done']);
    assert.equal(read.settings.new_product.repo_name_rule, 'app-{scope_id}', 'a chosen value is kept');
    const status = c.p.log.querySelectorAll('ul.status').pop()!;
    assert.doesNotMatch(status.textContent, /GA gap/);
    assert.match(status.textContent, /Fleet can reach the GitHub organization acme/);
    assert.deepEqual(c.chipLabels(), ["Next: create each agent's GitHub App", "Create the fleet's test product", 'Set up a product', 'Change fleet configuration', 'Check again']);
    assert.ok(c.chipEls()[0]!.classList.contains('primary'));
    await c.click("Next: create each agent's GitHub App");
    // With no factory, the GitHub Apps step says plainly why no app can be created here.
    assert.ok(c.calls.includes('GET /portal-api/github-apps'), c.calls.join('\n'));
    assert.match(c.lastSaid(), /This portal is not pointed at a factory\. The fleet agents' GitHub Apps are created through the factory, which keeps their keys\./);
    assert.doesNotMatch(c.lastSaid(), /coming soon/);
    assert.ok(c.chipLabels().includes('Set up a product'), 'the readiness chips are offered again');
  } finally { c.close(); }
});

test('a drafting table DRAFT is already installed in is named instead of the proposal; a bad answer is explained plainly', async () => {
  const c = await startChat({ products: true });
  try {
    await c.fill('Widget Co');
    await c.click('Google Cloud (GCP)');
    await c.click('us-central1');
    await c.fill('widget-co');
    await c.click('Fleet admins only');
    await c.click('Jira');
    assert.match(c.lastSaid(), /I suggest widget-co\/widget-co-drafting-table\. If DRAFT is already installed in another repo, name that one instead\./);
    assert.equal(c.chipLabels()[0], 'Use "widget-co/widget-co-drafting-table"');
    assert.ok(c.chipLabels().includes('acme/widget-shop'), 'repos the portal knows are offered: ' + c.chipLabels().join(' | '));
    const err = await c.fill('not a repo');
    assert.equal(err, 'Enter a repo name, like widget-co-drafting-table, or owner/name.');
    assert.equal(await c.fill('other-org/architecture'), '');
    await c.click('Yes, DRAFT is installed there');
    await c.click('No, Thanos creates and deploys nothing');
    const text = c.recap().textContent;
    assert.match(text, /Let Thanos create and deployNo, Thanos creates and deploys nothing/);
    assert.match(text, /other-org\/architecture \(DRAFT is already installed there\)/);
    assert.match(text, /Jira keys are the product ID in capitals, e\.g\. WIDGETSHOP/);
    assert.doesNotMatch(text, /Boards are named/, 'board defaults are for GitHub Projects only');
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    // A product exists, so Thanos's product environment is offered.
    assert.ok(c.chipLabels().includes("Set up Thanos's environment for a product"), c.chipLabels().join(' | '));
    // Saying DRAFT is installed in the named repo records already-adopted.
    assert.deepEqual((await c.settings.get()).draft, { answer: 'already-adopted', drafting_table: 'other-org/architecture' });
  } finally { c.close(); }
});

for (const [pick, template, visibility] of [['Internal repos that start empty', '', 'internal'], ['Private copies of acme/template', 'acme/template', 'private']] as const) {
  test(`a template and internal repos do not go together, so the admin chooses: ${pick}`, async () => {
    const c = await startChat({ saved: savedFleet, stored: (settings: any) => ({ step: 'fleet:recap', fBase: JSON.stringify(settings),
      f: { ...settings, new_product: { ...settings.new_product, repo_visibility: 'internal', repo_template: 'acme/template' } } }) });
    try {
      assert.equal(c.lastSaid(), 'GitHub cannot copy a template repo into an internal repo. Which one do you want?');
      await c.click(pick);
      c.recap().querySelector('button.save')!.click();
      await c.settle();
      const { new_product: n } = await c.settings.get();
      assert.deepEqual([n.repo_template, n.repo_visibility || 'private'], [template, visibility]);
    } finally { c.close(); }
  });
}

test('a bare repo name for the drafting table is a repo in the chosen organization', async () => {
  const c = await startChat({ saved: savedFleet, stored: (settings) => ({ step: 'fleet:recap', f: settings, fBase: JSON.stringify(settings) }) });
  try {
    c.recap().querySelector('button[data-change="draftingTable"]')!.click();
    await c.settle();
    assert.equal(c.chipLabels()[0], 'Keep "acme/acme-drafting-table"');
    assert.equal(await c.fill('architecture'), '');
    await c.click('Yes, DRAFT is installed there');
    assert.match(c.recap().textContent, /acme\/architecture \(DRAFT is already installed there\)/);
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.deepEqual((await c.settings.get()).draft, { answer: 'already-adopted', drafting_table: 'acme/architecture' });
  } finally { c.close(); }
});

test('a session kept from before with "No DRAFT" is treated as not answered: the chat asks for the drafting table again', async () => {
  const c = await startChat({
    saved: savedFleet,
    stored: (settings) => {
      const old = { ...(settings as Record<string, unknown>), draft: { answer: 'no-draft', drafting_table: '' } };
      return { step: 'fleet:recap', f: old, fBase: JSON.stringify(settings) };
    },
  });
  try {
    assert.match(c.lastSaid(), /I suggest acme\/acme-drafting-table\./);
    assert.ok(!c.chipLabels().some((l) => /No DRAFT/.test(l)), c.chipLabels().join(' | '));
    await c.click('Use "acme/acme-drafting-table"');
    await c.click('Yes, DRAFT is installed there');
    assert.match(c.recap().textContent, /acme\/acme-drafting-table/);
  } finally { c.close(); }
});

test('with every other setting saved but no drafting table, the chat goes straight to the drafting table', async () => {
  const { draft: _d, ...noDraft } = savedFleet;
  const c = await startChat({ saved: noDraft });
  try {
    assert.ok(c.messages().some((m) => /DRAFT is required, and the fleet configuration has no drafting table yet/.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /I suggest acme\/acme-drafting-table\./);
    await c.click('Use "acme/acme-drafting-table"');
    assert.equal(c.lastSaid(), 'Is DRAFT already installed in acme/acme-drafting-table?');
    await c.click('No, set DRAFT up there');
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.deepEqual((await c.settings.get()).draft, { answer: 'want-to-adopt', drafting_table: 'acme/acme-drafting-table' });
    const status = c.p.log.querySelectorAll('ul.status').pop()!;
    assert.match(status.textContent, /DRAFT drafting table/);
    assert.doesNotMatch(status.textContent, /Needed:/);
    // A new drafting table is not done yet: readiness names the DRAFT setup step to run.
    assert.match(status.textContent, /Not set up.*DRAFT is not set up in it yet\. Next: run the DRAFT setup step, node portal\/src\/setup\/cli\.ts --org acme --drafting-table acme\/acme-drafting-table/);
  } finally { c.close(); }
});

test('once DRAFT is set up in a new drafting table, the admin says so and readiness shows it done', async () => {
  const c = await startChat({ saved: savedFleet, stored: (settings) => ({ step: 'fleet:recap', f: settings, fBase: JSON.stringify(settings) }) });
  try {
    c.recap().querySelector('button[data-change="draftingTable"]')!.click();
    await c.settle();
    assert.deepEqual(c.chipLabels().slice(0, 2), ['Keep "acme/acme-drafting-table"', 'DRAFT is now set up in "acme/acme-drafting-table"']);
    await c.click('DRAFT is now set up in "acme/acme-drafting-table"');
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.deepEqual((await c.settings.get()).draft, { answer: 'already-adopted', drafting_table: 'acme/acme-drafting-table' });
    const status = c.p.log.querySelectorAll('ul.status').pop()!;
    assert.match(status.textContent, /DoneDRAFT drafting tableDrafting table: acme\/acme-drafting-table\. DRAFT is installed there\./);
  } finally { c.close(); }
});

const savedFleet = {
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: '' },
  new_product: { github_org: 'acme', backlog_tool: 'github' },
  draft: { answer: 'want-to-adopt', drafting_table: 'acme/acme-drafting-table' },
  repo_creation: { who: 'fleet-admins' },
  thanos: { deploys: 'yes' },
};
const recapOf = (c: Awaited<ReturnType<typeof startChat>>) => c.recap().textContent;
const change = async (c: Awaited<ReturnType<typeof startChat>>, key: string) => {
  c.recap().querySelector(`button[data-change="${key}"]`)!.click();
  await c.settle();
};

test('changing the cloud from the recap asks the region again and goes back to the recap', async () => {
  const c = await startChat({ saved: savedFleet, stored: (settings) => ({ step: 'fleet:recap', f: settings, fBase: JSON.stringify(settings) }) });
  try {
    assert.ok(c.recap(), 'the kept recap is shown');
    await change(c, 'cloud');
    await c.click('Google Cloud (GCP)');
    assert.match(c.lastSaid(), /Which region/);
    await c.click('europe-west1');
    const text = recapOf(c);
    assert.match(text, /Google Cloud \(GCP\)/);
    assert.match(text, /europe-west1/);
    assert.doesNotMatch(c.lastSaid(), /In which GitHub organization|company's name/);
  } finally { c.close(); }
});

test('changing the organization clears a drafting table in the old one and proposes the new one again', async () => {
  const c = await startChat({ saved: savedFleet, stored: (settings) => ({ step: 'fleet:recap', f: settings, fBase: JSON.stringify(settings) }) });
  try {
    await change(c, 'org');
    assert.equal(await c.fill('widget-co'), '');
    assert.match(c.lastSaid(), /I suggest widget-co\/acme-drafting-table\./);
    assert.ok(!c.chipLabels().some((l) => /acme\/acme-drafting-table/.test(l)), 'the old drafting table is not offered');
    await c.click('Use "widget-co/acme-drafting-table"');
    await c.click('Yes, DRAFT is installed there');
    const text = recapOf(c);
    assert.match(text, /widget-co\/acme-drafting-table/);
    assert.doesNotMatch(text, /acme\/acme-drafting-table/);
  } finally { c.close(); }
});

test('an organization the fleet cannot reach is not written into the answers unless the admin uses it anyway', async () => {
  const notReady = (org: string): OrgItem => ({ id: 'github-org', label: 'x', state: 'not-ready', detail: `Not ready: all six fleet agents: its GitHub App is installed on acme, not on ${org}.` });
  const c = await startChat({ saved: savedFleet, orgAccess: notReady, stored: (settings) => ({ step: 'fleet:recap', f: settings, fBase: JSON.stringify(settings) }) });
  try {
    await change(c, 'org');
    await c.fill('typo-org');
    assert.match(c.messages().join('\n'), /The fleet can't reach typo-org yet/);
    await c.click('Enter another organization');
    assert.equal(c.chipLabels()[0], 'Keep "acme"', 'the unverified organization was not kept');
    await c.fill('typo-org');
    await c.click('Use "typo-org" anyway');
    await c.click('Use "typo-org/acme-drafting-table"');
    await c.click('Yes, DRAFT is installed there');
    assert.match(recapOf(c), /GitHub organizationtypo-org/);
  } finally { c.close(); }
});

test('a session draft is not resumed over settings someone saved since; the chat says so and starts again', async () => {
  const c = await startChat({
    saved: savedFleet,
    stored: (settings) => {
      const old = JSON.parse(JSON.stringify(settings)) as { company_name: string };
      const draft = { ...old, company_name: 'Old Draft Name' };
      return { step: 'fleet:recap', f: draft, fBase: JSON.stringify({ ...old, company_name: 'Before Someone Saved' }) };
    },
  });
  try {
    assert.ok(c.messages().some((m) => /saved since you started these answers, so I'm starting again from what is saved now/.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /What is the company's name\?/);
    assert.equal(c.chipLabels()[0], 'Keep "Acme"', 'the saved company name, not the stale draft');
    assert.ok(!c.p.log.textContent.includes('Old Draft Name'));
  } finally { c.close(); }
});

test('a session draft started from the settings still saved is resumed as it was', async () => {
  const c = await startChat({
    saved: savedFleet,
    stored: (settings) => ({ step: 'fleet:recap', f: { ...(settings as object), company_name: 'Acme Renamed' }, fBase: JSON.stringify(settings) }),
  });
  try {
    assert.ok(c.messages().some((m) => /I still have the answers from this session/.test(m)));
    assert.match(recapOf(c), /Acme Renamed/);
  } finally { c.close(); }
});

const complete = {
  company_name: 'Acme',
  cloud: { target: 'aws', region: 'us-east-1', environment: 'dev' },
  new_product: {
    github_org: 'acme', repo_name_rule: '{scope_id}', repo_visibility: 'private', repo_template: '', base_branch: 'main',
    required_checks: [], backlog_tool: 'github', board_title_rule: '{name}',
    board_columns: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], board_template_project: '', jira_project_key_rule: '',
  },
  draft: { answer: 'already-adopted', drafting_table: 'acme/drafting-table' },
  repo_creation: { who: 'any-product-team' },
  thanos: { deploys: 'yes' },
};

test('fleet setup, once ready, offers product onboarding as its own screen and asks no product questions', async () => {
  const c = await startChat({ saved: complete });
  try {
    assert.match(c.lastSaid(), /What would you like to do\?/);
    assert.ok(!/project/i.test(c.p.log.textContent), c.p.log.textContent);
    await c.click('Set up a product');
    assert.equal(c.location.href, '/ui/setup/product', 'Set up a product opens product onboarding');
    assert.doesNotMatch(c.p.log.textContent, /existing product|Brand-new/);
  } finally { c.close(); }
});

test('product onboarding asks about the product, never a project, and keeps its own answers', async () => {
  const c = await startChat({ mode: 'product', admin: false, saved: complete });
  try {
    assert.ok(c.messages().some((m) => /Let's enable your product for the fleet, so the fleet's agents can work on it\./.test(m)), c.messages().join('\n'));
    assert.equal(c.lastSaid(), 'Is this an existing product, with code already in GitHub, or a brand-new one?');
    assert.deepEqual(c.chipLabels(), ['Existing product', 'Brand-new product']);
    assert.ok(!c.calls.some((x) => x.includes('fleet-settings')), 'product onboarding never reads the fleet configuration');
    await c.click('Existing product');
    assert.ok(c.p.root.querySelector('li[data-check="kind"]')!.classList.contains('done'));
    assert.match(c.lastSaid(), /What is the product called\?/);
    assert.ok(c.store.has('portal-product-setup:user:admin'), 'answers are kept under the product onboarding key');
    assert.ok(!c.store.has('portal-setup:user:admin'));
    assert.doesNotMatch(c.p.log.textContent, /project/i);
  } finally { c.close(); }
});

test('fleet setup sends the Thanos environment question for a product to product onboarding', async () => {
  const c = await startChat({ saved: complete, products: true });
  try {
    await c.click('Check fleet readiness');
    await c.click("Set up Thanos's environment for a product");
    assert.equal(c.location.href, '/ui/setup/product?thanos=1');
    assert.doesNotMatch(c.lastSaid(), /Which product should I set up/, 'fleet setup does not ask it');
  } finally { c.close(); }
});

test('product onboarding asks a fleet admin which product Thanos\'s environment is for', async () => {
  const c = await startChat({ mode: 'product', saved: complete, products: true, search: '?thanos=1' });
  try {
    assert.equal(c.lastSaid(), "Which product should I set up Thanos's environment for?");
    assert.ok(c.chipLabels().includes('Enable a new product instead'), c.chipLabels().join(' | '));
    await c.click(/Widget Shop/);
    assert.match(c.lastSaid(), /Where should Thanos create the cloud infrastructure for Widget Shop\?/);
    assert.ok(c.store.has('portal-product-setup:user:admin'));
    await c.click('Set up later');
    assert.deepEqual(c.chipLabels(), ['Enable another product']);
  } finally { c.close(); }
});

test('product onboarding tells a non-admin who comes for Thanos that a fleet admin does it, then asks about the product', async () => {
  const c = await startChat({ mode: 'product', admin: false, saved: complete, search: '?thanos=1' });
  try {
    assert.ok(c.messages().some((m) => /A fleet admin sets up where Thanos creates a product's infrastructure\./.test(m)), c.messages().join('\n'));
    assert.equal(c.lastSaid(), 'Is this an existing product, with code already in GitHub, or a brand-new one?');
  } finally { c.close(); }
});

const oldProductSession = JSON.stringify({ a: { repos: [], kind: 'existing', name: 'Pantry', purposeFor: null, purposeKind: null, scope_id: 'pantry', techLead: '', pm: '', plannedRepo: '' }, step: 'code', sub: null, f: null, fBase: null });

test('product answers kept under fleet setup\'s old key are moved to product onboarding and resumed there', async () => {
  const c = await startChat({ mode: 'product', saved: complete, storedRaw: { 'portal-setup:user:admin': oldProductSession } });
  try {
    assert.ok(c.messages().some((m) => /I still have the answers from this session\./.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /Where does the code live\?/);
    assert.ok(!c.store.has('portal-setup:user:admin'), 'the old key is cleared');
    assert.match(c.store.get('portal-product-setup:user:admin')!, /"name":"Pantry"/);
  } finally { c.close(); }
});

test('fleet setup moves old product answers to product onboarding and says where they are', async () => {
  const c = await startChat({ saved: complete, storedRaw: { 'portal-setup:user:admin': oldProductSession } });
  try {
    assert.ok(c.messages().some((m) => /Your unfinished product answers are kept on product onboarding\./.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /What would you like to do\?/);
    assert.match(c.store.get('portal-product-setup:user:admin')!, /"step":"code"/);
    assert.doesNotMatch(c.store.get('portal-setup:user:admin') ?? '', /Pantry/, 'fleet setup keeps no product answers');
  } finally { c.close(); }
});

// Guided setup creates each fleet agent's GitHub App (map demo d8; docs/guided-setup.md, "Guided setup creates each
// fleet agent's GitHub App"). The list is the portal's answer from the factory, stubbed here.
const appRows = [
  { role: 'flow', name: 'Flo', id: 'acme-flow', state: 'no-app', detail: 'No GitHub App yet.' },
  { role: 'archie', name: 'Archie', id: 'acme-archie', state: 'not-installed', detail: 'Its GitHub App is not installed on acme yet.', installUrl: 'https://github.com/apps/acme-archie/installations/new' },
  { role: 'cody', name: 'Cody', id: 'acme-cody', state: 'installed', detail: 'Installed on acme with its minimum permissions.' },
  { role: 'rev', name: 'Rev', id: 'acme-rev', state: 'not-installed', detail: 'Its GitHub App is not installed on acme yet.' },
  { role: 'tessa', name: 'Tessa', id: 'acme-tessa', state: 'missing-permissions', detail: 'Its GitHub App is installed on acme but lacks checks:read.' },
  { role: 'thanos', name: 'Thanos', id: 'acme-thanos', state: 'unknown', detail: 'The factory could not report its GitHub App just now.' },
];

test('the GitHub Apps step lists each fleet agent and creates or installs its app from the chat', async () => {
  const c = await startChat({ saved: savedFleet, search: '?apps=1', githubApps: () => ({ org: 'acme', canCreate: true, agents: appRows }) });
  try {
    assert.ok(c.calls.includes('GET /portal-api/github-apps'), c.calls.join('\n'));
    const list = c.p.log.querySelectorAll('ul.status').pop()!;
    for (const row of appRows) assert.ok(list.querySelector(`li[data-app="${row.role}"]`), row.role);
    assert.match(list.textContent, /No app yetFloNo GitHub App yet\./);
    assert.match(list.textContent, /InstalledCodyInstalled on acme with its minimum permissions\./);
    assert.match(c.p.log.textContent, /its key goes straight to the factory's Keymaster, so nobody sees or pastes it/);
    assert.deepEqual(c.chipLabels(), ['Create GitHub App for Flo', "Install Archie's app on GitHub", "Install Rev's app on GitHub", 'Check again', 'Back to fleet readiness']);
    assert.ok(c.chipEls()[0]!.classList.contains('primary'));

    await c.click('Create GitHub App for Flo');
    const forms = c.p.root.querySelectorAll('form').filter((f) => f.getAttribute('action') === '/ui/setup/github-app/start');
    assert.equal(forms.length, 1);
    assert.equal(forms[0]!.getAttribute('method'), 'post');
    assert.ok(forms[0]!.submitted, 'the form is sent to the portal');
    const inputs = forms[0]!.querySelectorAll('input');
    assert.deepEqual(inputs.map((i) => [i.getAttribute('name'), i.value]), [['agent', 'flow']]);

    await c.click("Install Archie's app on GitHub");
    assert.equal(c.location.href, 'https://github.com/apps/acme-archie/installations/new');
    await c.click("Install Rev's app on GitHub");
    const revForm = c.p.root.querySelectorAll('form').filter((f) => f.getAttribute('action') === '/ui/setup/github-app/start').pop()!;
    assert.deepEqual(revForm.querySelectorAll('input').map((i) => i.value), ['rev'], 'with no install page named, the portal finds it through the factory');
  } finally { c.close(); }
});

test('the GitHub Apps step says when every app is installed, and leads on', async () => {
  const done = appRows.map((r) => ({ ...r, state: 'installed', detail: 'Installed on acme with its minimum permissions.' }));
  const c = await startChat({ saved: savedFleet, search: '?apps=1', githubApps: () => ({ org: 'acme', canCreate: true, agents: done }) });
  try {
    assert.equal(c.lastSaid(), "All six fleet agents' GitHub Apps are installed on acme with their minimum permissions.");
    assert.deepEqual(c.chipLabels(), ['Next: fleet readiness', 'Check again', 'Back to fleet readiness']);
    assert.ok(c.chipEls()[0]!.classList.contains('primary'));
  } finally { c.close(); }
});

// Guided setup sets the fleet budget (map demo d9; docs/guided-setup.md, "Guided setup sets the fleet budget"). The
// portal's answers from the factory are stubbed here.
test('the fleet budget step offers monthly amounts, confirms the split, and sets it', async () => {
  const posted: unknown[] = [];
  const agents = ['Flo', 'Archie', 'Cody', 'Rev', 'Tessa', 'Thanos'].map((name) => ({ role: name.toLowerCase(), name, id: 'acme-' + name.toLowerCase(), state: 'PENDING_BUDGET', perMonthUsd: null }));
  const c = await startChat({
    saved: savedFleet, search: '?budget=1',
    fleetBudget: (method, body) => {
      if (method === 'POST') { posted.push(body); return { status: 200, body: { message: 'The fleet budget is $100 a month, split across the six agents. Their deploys have started; check again in a minute or two.' } }; }
      return { status: 200, body: { agents, factoryMonthUsd: 300, choices: [50, 100, 150, 200, 300], fleetMonthUsd: null, splits: { 100: { flo: 5, archie: 11.09, cody: 36.5, rev: 25.62, tessa: 13.87, thanos: 7.92 } } } };
    },
  });
  try {
    const list = c.p.log.querySelectorAll('ul.status').pop()!;
    assert.match(list.textContent, /No budget yetFloWaiting for its budget/);
    assert.match(c.p.log.textContent, /This factory allows \$300 a month in all/);
    assert.equal(c.lastSaid(), 'Pick the fleet\'s monthly budget. I split it by how much each agent is expected to use.');
    assert.deepEqual(c.chipLabels(), ['$50 a month', '$100 a month', '$150 a month', '$200 a month', '$300 a month', 'Back to fleet readiness']);
    await c.click('$100 a month');
    assert.equal(c.lastSaid(), 'Set the fleet budget to $100 a month? Each month: Flo $5, Archie $11.09, Cody $36.50, Rev $25.62, Tessa $13.87, Thanos $7.92. Each agent waiting for its budget is then deployed.');
    assert.deepEqual(posted, [], 'nothing is set before the admin confirms');
    await c.click('Set $100 a month');
    assert.deepEqual(posted, [{ monthlyUsd: 100 }]);
    assert.match(c.p.log.textContent, /The fleet budget is \$100 a month, split across the six agents\./);
    assert.deepEqual(c.chipLabels(), ['Next: fleet readiness', 'See the fleet budget']);
  } finally { c.close(); }
});

test('the proposed drafting table is not assumed to be new: saying DRAFT is installed there records already-adopted', async () => {
  const { draft: _d, ...noDraft } = savedFleet;
  const c = await startChat({ saved: noDraft });
  try {
    await c.click('Use "acme/acme-drafting-table"');
    assert.equal(c.lastSaid(), 'Is DRAFT already installed in acme/acme-drafting-table?');
    assert.deepEqual(c.chipLabels(), ['Yes, DRAFT is installed there', 'No, set DRAFT up there']);
    await c.click('Yes, DRAFT is installed there');
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.deepEqual((await c.settings.get()).draft, { answer: 'already-adopted', drafting_table: 'acme/acme-drafting-table' });
  } finally { c.close(); }
});

// The fleet's test product (docs/guided-setup.md, "The fleet's test product"): the step shows the plan from the saved
// guidelines, confirms, creates it, and says what Flo is doing; Thanos's questions then ask only what is left.
test('the fleet\'s test product step shows the plan, confirms, creates it, and leads to Thanos\'s questions', async () => {
  const runningFlow: FlowRunner = {
    async start(input) { return { runId: 'run-1', state: 'running', progress: 'Flo is creating the repo.', startedBy: input.authorization.principal }; },
  };
  const c = await startChat({ saved: complete, search: '?testproduct=1', flowRunner: runningFlow });
  try {
    assert.ok(c.calls.includes('GET /portal-api/new-product/plan?name=Fleet%20test%20product&scope_id=fleet-test-product'), c.calls.join('\n'));
    const card = c.p.log.querySelectorAll('div.recap').pop()!;
    assert.match(card.textContent, /Repoacme\/fleet-test-product \(private\)/);
    assert.match(card.textContent, /BoardFleet test product/);
    assert.match(c.lastSaid(), /^Create it\? Flo then creates the repo acme\/fleet-test-product, the board Fleet test product/);
    assert.ok(!c.calls.includes('POST /portal-api/fleet-test-product'), 'nothing is made before the admin confirms');
    await c.click("Create the fleet's test product");
    assert.ok(c.calls.includes('POST /portal-api/fleet-test-product'));
    assert.ok(c.messages().some((m) => /^Created the fleet's test product fleet-test-product\./.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /Thanos still needs the test product's cloud account and credential reference\. Those are not in the guidelines, so you answer them\. Cloud, region and environment come from the saved guidelines\./);
    assert.doesNotMatch(c.p.log.textContent, /project/i);
    await c.click("Answer Thanos's questions for the fleet's test product");
    assert.equal(c.location.href, '/ui/setup/product?thanos=1&product=fleet-test-product');
  } finally { c.close(); }
});

test('Thanos\'s questions for the fleet\'s test product start with cloud, region and environment from the guidelines', async () => {
  const c = await startChat({ mode: 'product', saved: complete, search: '?thanos=1&product=fleet-test-product' });
  try {
    assert.ok(c.messages().some((m) => /come from the saved new-product guidelines: AWS \/ us-east-1 \/ dev\. Four questions are left: the cloud account, the credential reference, who may reach it and whether its data is protected\./.test(m)), c.messages().join('\n'));
    assert.equal(c.lastSaid(), "Which AWS account should Thanos create the fleet's test product's infrastructure in?");
  } finally { c.close(); }
});

test('readiness offers creating the fleet\'s test product once the budget and apps steps are done', async () => {
  const c = await startChat({ saved: complete });
  try {
    await c.click('Check fleet readiness');
    assert.ok(c.chipLabels().includes("Create the fleet's test product"), c.chipLabels().join(' | '));
    await c.click("Create the fleet's test product");
    assert.match(c.lastSaid(), /^Create it\?/);
  } finally { c.close(); }
});

test('when Flo\'s run for the test product failed, the chat offers to start Flo again and POSTs again', async () => {
  // With no factory and no GitHub creators configured, the local Flo stand-in cannot create the repo, so its run fails.
  const c = await startChat({ saved: complete, search: '?testproduct=1' });
  try {
    await c.click("Create the fleet's test product");
    assert.ok(c.chipLabels().includes('Start Flo again'), c.chipLabels().join(' | ') + '\n' + c.messages().join('\n'));
    const posts = () => c.calls.filter((x) => x === 'POST /portal-api/fleet-test-product').length;
    assert.equal(posts(), 1);
    await c.click('Start Flo again');
    assert.equal(posts(), 2);
    assert.ok(c.chipLabels().includes('Start Flo again'), 'it failed again, so the retry is offered again');
  } finally { c.close(); }
});

for (const state of ['unknown', 'lost'] as const) {
  test(`when Flo's run for the test product is ${state}, the chat says so and offers to start Flo again`, async () => {
    const progress = `The portal cannot tell how it went (${state}).`;
    let starts = 0;
    const flowRun = () => { starts += 1; return { runId: state === 'lost' ? `run-${starts}` : '', state, progress }; };
    const c = await startChat({ saved: complete, search: '?testproduct=1', flowRun });
    try {
      await c.click("Create the fleet's test product");
      assert.ok(c.messages().includes(progress), c.messages().join('\n'));
      await c.click('Start Flo again');
      assert.equal(starts, 2);
      assert.ok(c.chipLabels().includes('Start Flo again'));
    } finally { c.close(); }
  });
}

// docs/guided-setup.md, "Every setup screen shows the next step" (#266).
const planned = { org: 'acme', repo: 'acme/fleet-test-product', boardTitle: 'Fleet test product' };
const help = {
  kind: 'add', agent: 'Flo', app: 'flow-acme', org: 'acme', permissions: ['Administration: Read and write'], text: "Flo's GitHub App flow-acme needs Administration: Read and write.",
  links: [
    { label: "Open flow-acme's Permissions & events", url: 'https://github.com/organizations/acme/settings/apps/flow-acme/permissions' },
    { label: 'Accept the change on acme', url: 'https://github.com/organizations/acme/settings/installations' },
    { label: 'Elsewhere', url: 'https://evil.example/organizations/acme/settings/apps' },
  ],
};
const hrefs = (c: Awaited<ReturnType<typeof startChat>>) => c.p.log.querySelectorAll('a').map((a) => (a as unknown as { href: string }).href);

test('each item of the Fleet setup checklist opens its step with its state and a way on', async () => {
  const c = await startChat({ saved: complete });
  try {
    const card = c.p.document.getElementById('fleet-card')!;
    const buttons = card.querySelectorAll('button.step-link');
    assert.equal(buttons.length, 8);
    for (const b of buttons) {
      assert.equal(b.type, 'button');
      assert.ok(b.getAttribute('aria-label'));
      b.click();
      await c.settle();
      assert.ok(c.chipLabels().includes('Back to fleet readiness'), c.chipLabels().join(' | '));
      assert.equal(c.chipEls().filter((x) => x.classList.contains('primary')).length, 1, c.chipLabels().join(' | '));
    }
    card.querySelector('li[data-fleet="finley"]')!.querySelector('button')!.click();
    await c.settle();
    assert.match(c.lastSaid(), /Chuck Finley comes with the factory/);
    card.querySelector('li[data-fleet="github-apps"]')!.querySelector('button')!.click();
    await c.settle();
    assert.equal(c.chipLabels()[0], 'Open the GitHub Apps step');
  } finally { c.close(); }
});

test('the test product step asks for Flo\'s missing Administration before she is started, with links only to GitHub', async () => {
  let missing = true;
  const c = await startChat({ saved: complete, search: '?testproduct=1', testProduct: (b) => ({ ...b, setupPermission: missing ? help : null }) });
  try {
    assert.deepEqual(c.chipLabels(), ['Check again', 'Back to fleet readiness']);
    assert.deepEqual(hrefs(c), help.links.slice(0, 2).map((l) => l.url));
    missing = false;
    await c.click('Check again');
    assert.equal(c.chipLabels()[0], "Create the fleet's test product");
  } finally { c.close(); }
});

test('the test product step follows Flo\'s run by itself and says plainly when it ended without an answer', async () => {
  const registry = new InMemoryProductRegistry();
  let ended = false;
  const timers: Array<() => unknown> = [];
  const flowRunner: FlowRunner = {
    async start(input) {
      const run: FlowRunRecord = { runId: 'run-1', state: 'running', progress: 'Flo is starting.', startedBy: input.authorization.principal, purpose: 'onboarding', onboarding: { planned } };
      await registry.recordFlowRun(input.product.productId, run);
      return run;
    },
    async refreshRun(r) {
      return ended ? { ...r, state: 'failed', failure: 'old words', onboarding: { planned, report: {} } } : { ...r, progress: 'Flo is working on the repo.' };
    },
  };
  const environment = { recorded: true, environment: { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'dev', credentialRef: 'env:THANOS' } };
  const c = await startChat({ saved: complete, search: '?testproduct=1', registry, flowRunner, timers, testProduct: (b) => ({ ...b, environment }) });
  try {
    await c.click("Create the fleet's test product");
    assert.equal(c.lastSaid(), 'This screen updates by itself. You can wait here.');
    await timers.shift()!();
    assert.ok(c.messages().includes('Flo is working on the repo.'), c.messages().join('\n'));
    ended = true;
    await timers.shift()!();
    await c.settle();
    assert.match(c.lastSaid(), /^Flo's run run-1 ended without an answer/);
    assert.equal(c.chipLabels()[0], 'Start Flo again');
    assert.ok(!c.messages().some((m) => /Thanos still needs/.test(m)));
    assert.equal(timers.length, 0);
  } finally { c.close(); }
});

test('leaving the test product step stops following Flo\'s run', async () => {
  const registry = new InMemoryProductRegistry();
  const timers: Array<() => unknown> = [];
  const c = await startChat({ saved: complete, search: '?testproduct=1', registry, timers, flowRun: () => ({ runId: 'run-1', state: 'running', progress: 'Working.' }) });
  try {
    await c.click("Create the fleet's test product");
    await c.click('Back to fleet readiness');
    const before = c.calls.length;
    await timers.shift()!();
    assert.equal(c.calls.length, before);
    assert.equal(timers.length, 0);
  } finally { c.close(); }
});

test('the chat says whether the test product\'s default branch is protected', async () => {
  for (const branchProtected of [true, false]) {
    const flowRun = () => ({ runId: 'run-1', state: 'succeeded' as const, progress: 'x', result: 'Done.', purpose: 'onboarding' as const, onboarding: { report: { branchProtected } } });
    const c = await startChat({ saved: complete, search: '?testproduct=1', flowRun });
    try {
      await c.click("Create the fleet's test product");
      assert.ok(c.messages().some((m) => m.startsWith(branchProtected ? 'The default branch is protected.' : 'The default branch is not protected.')), c.messages().join('\n'));
      assert.equal(c.chipLabels().includes('Start Flo again'), false);
    } finally { c.close(); }
  }
});

test('the chat gives the warning that an agent could merge its own work, after setting up the test product', async () => {
  const progress = "Flo's run run-1 finished. Warning: an agent may be able to merge its own work. Flo did not say whether the default branch is protected.";
  const c = await startChat({ saved: complete, search: '?testproduct=1', flowRun: () => ({ runId: 'run-1', state: 'succeeded', progress, result: 'Done.', purpose: 'onboarding' }) });
  try {
    await c.click("Create the fleet's test product");
    assert.ok(c.messages().some((m) => m.startsWith('Warning: an agent may be able to merge its own work.')), c.messages().join('\n'));
  } finally { c.close(); }
});

/** Product onboarding for an existing product, kept at the repo question. */
async function atRepo(admin = true) {
  const flowRun = () => ({ runId: 'run-1', state: 'running' as const, progress: 'Flo is onboarding it.' });
  const c = await startChat({ mode: 'product', admin, saved: complete, flowRun, storedRaw: { 'portal-product-setup:user:admin': oldProductSession } });
  await c.fill('acme/pantry');
  return c;
}
const savedProduct = (c: Awaited<ReturnType<typeof startChat>>) => c.bodies.find((b) => b.path === '/portal-api/products')!.body;
async function pickPeopleAndSave(c: Awaited<ReturnType<typeof startChat>>) {
  for (let i = 0; i < 2; i++) await c.click('user:admin (you)');
  const card = c.recap();
  card.querySelector('button.save')!.click();
  await c.settle();
  return card.textContent;
}

for (const [answer, protect] of [['Yes, protect it', true], ['No, leave it as it is', false]] as const) {
  test(`an existing repo: the chat says what protection changes, and "${answer}" is what is saved`, async () => {
    const c = await atRepo();
    try {
      assert.match(c.lastSaid(), /^Should Flo protect the default branch of acme\/pantry\?.*pull request with one approval.*A check named test must pass.*no pull request can merge.*No force push.*If you say no, Flo changes no rules.*prove that the repo is yours/s);
      assert.deepEqual(c.chipLabels(), ['Yes, protect it', 'No, leave it as it is']);
      await c.click(answer);
      assert.match(await pickPeopleAndSave(c), new RegExp(`Protect the default branch${protect ? 'Yes' : 'No'} Change`));
      assert.equal(savedProduct(c).protectBranch, protect);
      const product = (await c.registry.get('pantry'))!;
      assert.equal(product.branchProtectionYes?.confirmedBy, protect ? 'user:admin' : undefined);
      assert.equal(product.branchProtectionYes?.repo, protect ? 'acme/pantry' : undefined);
    } finally { c.close(); }
  });
}

test('a session kept at the recap without an answer about protection saves no protection', async () => {
  const kept = JSON.parse(oldProductSession) as { a: Record<string, unknown>; step: string };
  Object.assign(kept.a, { repos: ['acme/pantry'], techLead: 'user:admin', pm: 'user:admin' });
  kept.step = 'recap';
  const c = await startChat({ mode: 'product', saved: complete, flowRun: () => ({ runId: 'run-1', state: 'running', progress: 'x' }), storedRaw: { 'portal-product-setup:user:admin': JSON.stringify(kept) } });
  try {
    const card = c.recap();
    assert.match(card.textContent, /Protect the default branchNo \(not answered\)/);
    card.querySelector('button.save')!.click();
    await c.settle();
    assert.equal(savedProduct(c).protectBranch, false);
    assert.equal((await c.registry.get('pantry'))!.branchProtectionYes, undefined);
  } finally { c.close(); }
});

test('the chat asks who may reach an AWS environment, refuses what Thanos refuses, and suggests no address', async () => {
  process.env.BCL_FLEET_STATE_DIR = mkdtempSync(join(tmpdir(), 'chat-env-'));
  const c = await startChat({ mode: 'product', saved: complete, products: true, search: '?thanos=1' });
  try {
    await c.click(/Widget Shop/);
    await c.click(/^The fleet default/);
    assert.equal(await c.fill('123456789012'), '');
    await c.click('Default AWS credentials where Thanos runs');
    assert.match(c.lastSaid(), /^Which addresses may reach Widget Shop on AWS\?/);
    assert.deepEqual(c.chipLabels(), ["I'll give them later"]);
    assert.doesNotMatch(c.p.log.textContent + c.p.answers.textContent, /0\.0\.0\.0/);
    for (const v of ['0.0.0.0/0', '0.0.0.0/1', '10.0.0.0/7', '1.2.3.256', '::/0', '1.2.3.4/33', 'anywhere', '10.0.0.0/8', '203.0.113.7', '198.51.100.9/24']) {
      if (addressRange(v)) continue;
      assert.match(await c.fill(`203.0.113.7, ${v}`), /no wider than \/8/, v);
    }
    // Left for later: it is saved, and the chat says Thanos will not create it.
    await c.click("I'll give them later");
    // Data protection: nothing is suggested, and the warning is plain whatever the answer.
    assert.ok(c.messages().some((m) => /^Should the database of Widget Shop be protected from loss\?/.test(m)));
    assert.match(c.lastSaid(), /^Protected or not, pull requests deployed to this environment run against this database, so their code can change or delete what is in it\./);
    assert.deepEqual(c.chipLabels(), ['Yes, protect the data', 'No, it can be removed with its data']);
    assert.ok(c.chipEls().every((x) => x.className === 'chip'));
    await c.click('Yes, protect the data');
    // Protected on AWS means HTTPS only, which needs a name.
    assert.match(c.lastSaid(), /^Which domain name should people open for Widget Shop\?.*HTTPS only/);
    for (const v of ['notes.example.com', 'https://notes.example.com, Z0123456789ABC', 'notes.example.com, zone', 'localhost, Z0123456789ABC']) assert.match(await c.fill(v), /^Like notes\.example\.com/, v);
    await c.click("I'll give them later");
    assert.match(c.recap().textContent, /Domain name for HTTPS\(not set: Thanos will not create it\)/);
    assert.match(c.recap().textContent, /Data protectionYes, protect the data/);
    assert.match(c.recap().textContent, /Who may reach it\(not set: Thanos will not create it\)/);
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.ok(c.messages().some((m) => /One thing is left.*no addresses may reach/.test(m)), c.messages().join('\n'));
  } finally { c.close(); }
  // Next time that is the first thing asked, and the answer is recorded the way Thanos records it.
  const again = await startChat({ mode: 'product', saved: complete, products: true, search: '?thanos=1' });
  try {
    await again.click(/Widget Shop/);
    assert.match(again.lastSaid(), /^Which addresses may reach Widget Shop on AWS\?/);
    for (const good of ['10.0.0.0/8, 203.0.113.7,198.51.100.9/24']) assert.equal(await again.fill(good), '');
    await again.click('Keep "Yes, protect the data"');
    assert.equal(await again.fill('Shop.example.com, Z0123456789ABC'), '');
    assert.match(again.recap().textContent, /Domain name for HTTPSshop\.example\.com, Z0123456789ABC/);
    again.recap().querySelector('button.save')!.click();
    await again.settle();
    assert.deepEqual((await readEnvironment(process.env.BCL_FLEET_STATE_DIR!, 'widget-shop'))?.allowedFrom, ['10.0.0.0/8', '203.0.113.7/32', '198.51.100.0/24']);
    assert.equal((await readEnvironment(process.env.BCL_FLEET_STATE_DIR!, 'widget-shop'))?.protectData, true);
    assert.equal((await readEnvironment(process.env.BCL_FLEET_STATE_DIR!, 'widget-shop'))?.domain, 'shop.example.com');
    assert.ok(!again.messages().some((m) => /One thing is left/.test(m)));
  } finally { again.close(); delete process.env.BCL_FLEET_STATE_DIR; }
});

// Who may create product repos (docs/guided-setup.md, "Who may create product repos").
test('with only who may create product repos unanswered, fleet setup asks just that and the recap says who answered', async () => {
  const { repo_creation: _r, ...unanswered } = complete;
  const c = await startChat({ saved: unanswered });
  try {
    assert.match(c.lastSaid(), /^Who at your company may create product repos\?/);
    await c.click('Fleet admins only');
    assert.match(recapOf(c), /Who may create product reposFleet admins only Change/);
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.equal((await c.settings.get()).repo_creation.who, 'fleet-admins');
    await c.click('Change fleet configuration');
    for (const label of [/^Keep "Acme"/, /^Keep "AWS"/, /^Keep "us-east-1"/, /^Keep "acme"/, /^Keep "Fleet admins only"/, /^Keep "GitHub/, /^Keep "acme/, /^Keep "Yes, Thanos/]) await c.click(label);
    assert.match(recapOf(c), /Fleet admins only \(answered by user:admin on \d{4}-\d\d-\d\d\)/);
  } finally { c.close(); }
});

// "Let Thanos create and deploy" (docs/thanos-environments.md section 3).
test('an install from before the question is asked it, and until then the recap and readiness say Thanos does nothing', async () => {
  const { thanos: _t, repo_creation, ...older } = complete;
  const c = await startChat({ saved: { ...older, repo_creation } });
  try {
    assert.ok(c.messages().some((m) => /^One question about the fleet has no answer yet/.test(m)), c.messages().join('\n'));
    assert.match(c.lastSaid(), /^Let Thanos create and deploy\?/);
    await c.click('No, Thanos creates and deploys nothing');
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.deepEqual([(await c.settings.get()).thanos.deploys, (await c.settings.get()).thanos.answered_by], ['no', 'user:admin']);
  } finally { c.close(); }
  const both = await startChat({ saved: older });
  try {
    assert.ok(both.messages().some((m) => /^Two questions about the fleet have no answer yet/.test(m)), both.messages().join('\n'));
    assert.match(both.lastSaid(), /^Who at your company may create product repos\?/);
    await both.click('Fleet admins only');
    assert.match(both.lastSaid(), /^Let Thanos create and deploy\?/);
    await both.click('Yes, Thanos may create and deploy');
    assert.match(recapOf(both), /Let Thanos create and deployYes, Thanos may create and deploy Change/);
  } finally { both.close(); }
});

test('recording an environment while Thanos is not turned on says that he creates and deploys nothing yet', async () => {
  for (const deploys of ['no', 'yes']) {
    process.env.BCL_FLEET_STATE_DIR = mkdtempSync(join(tmpdir(), 'chat-env-'));
    const c = await startChat({ mode: 'product', saved: { ...complete, cloud: { target: 'gcp', region: 'us-central1', environment: 'dev' }, thanos: { deploys } }, products: true, search: '?thanos=1' });
    try {
      await c.click(/Widget Shop/);
      await c.click(/^The fleet default/);
      assert.equal(await c.fill('my-project-1'), '');
      assert.match(c.lastSaid(), /number of the Google Cloud project my-project-1/);
      if (deploys === 'yes') await c.click('Leave it out');
      else { assert.match(await c.fill('my-project-1'), /digits only/); assert.equal(await c.fill('123456789012'), ''); }
      await c.click(/^Default Google|^Default gcloud|^Default GCP/);
      assert.match(c.lastSaid(), /run against this database/, 'asked on Google Cloud too');
      await c.click('No, it can be removed with its data');
      c.recap().querySelector('button.save')!.click();
      await c.settle();
      assert.equal(c.messages().some((m) => /^Thanos creates and deploys nothing yet/.test(m)), deploys === 'no', c.messages().join('\n'));
      assert.equal((await readEnvironment(process.env.BCL_FLEET_STATE_DIR, 'widget-shop'))?.protectData, false);
      assert.equal((await readEnvironment(process.env.BCL_FLEET_STATE_DIR, 'widget-shop'))?.projectNumber, deploys === 'yes' ? undefined : '123456789012');
    } finally { c.close(); delete process.env.BCL_FLEET_STATE_DIR; }
  }
});

test('a product team the company does not let create repos is told so, and is not asked about protection', async () => {
  const saved = { ...complete, repo_creation: { who: 'fleet-admins' } };
  const session = (kind: string) => ({ 'portal-product-setup:user:admin': JSON.stringify({ ...JSON.parse(oldProductSession), a: { ...JSON.parse(oldProductSession).a, kind } }) });
  const fresh = await startChat({ mode: 'product', admin: false, saved, storedRaw: session('new') });
  try {
    assert.match(fresh.lastSaid(), /^Your company lets only fleet admins create product repos.*Ask a fleet admin/s);
    assert.deepEqual(fresh.chipLabels(), ['Use an existing repo instead']);
  } finally { fresh.close(); }
  const flowRun = () => ({ runId: 'run-1', state: 'succeeded' as const, progress: 'x' });
  const old = await startChat({ mode: 'product', admin: false, saved, flowRun, storedRaw: session('existing') });
  try {
    await old.fill('acme/pantry');
    assert.ok(old.messages().some((m) => /^Flo leaves the branch rules of acme\/pantry as they are\. Your company lets only fleet admins/.test(m)), old.messages().join('\n'));
    assert.doesNotMatch(old.p.log.textContent, /Should Flo protect/);
    assert.match(await pickPeopleAndSave(old), /Protect the default branchNo Change/);
    assert.equal(savedProduct(old).protectBranch, false);
  } finally { old.close(); }
});

// A new product's repo already exists (docs/guided-setup.md). test/repo-ownership.test.ts covers what the server does.
/** Flo as the portal records her: she stops at a repo named "pantry" until it is proven, and makes any other. */
function stoppingFlow() {
  const starts: Array<{ prove: boolean; repoName: string; protect: boolean }> = [];
  let registry: InMemoryProductRegistry;
  const runner: FlowRunner = {
    async start(input) {
      const p = input.product, repoName = p.repoName ?? p.productId, prove = input.proveOwnership === true;
      starts.push({ prove, repoName, protect: Boolean(p.branchProtectionYes) });
      const stop = repoName === 'pantry' && !prove;
      const run: FlowRunRecord = {
        runId: `run-${starts.length}`, state: stop ? 'failed' : 'succeeded', progress: stop ? 'Stopped.' : `Flo onboarded ${p.name} on acme/${repoName}.`, startedBy: input.authorization.principal,
        ...(stop ? { failure: 'A repo named acme/pantry already exists.' } : {}), purpose: 'onboarding',
        onboarding: { planned: { org: 'acme', repo: `acme/${repoName}`, boardTitle: p.name }, ...(stop ? { report: { stopped: 'repo_exists' } } : {}) },
      };
      await registry.recordFlowRun(p.productId, run);
      return run;
    },
  };
  return { starts, runner, use: (r: InMemoryProductRegistry) => { registry = r; } };
}
async function atExistingRepo() {
  const flow = stoppingFlow();
  const kept = JSON.parse(oldProductSession) as { a: Record<string, unknown>; step: string };
  Object.assign(kept.a, { kind: 'new', plannedRepo: 'acme/pantry', techLead: 'user:admin', pm: 'user:admin' });
  kept.step = 'recap';
  const c = await startChat({ mode: 'product', admin: false, saved: complete, flowRunner: flow.runner, storedRaw: { 'portal-product-setup:user:admin': JSON.stringify(kept) } });
  flow.use(c.registry);
  c.recap().querySelector('button.save')!.click();
  await c.settle();
  assert.match(c.lastSaid(), /^A repo named acme\/pantry already exists\. Flo changed nothing in it\..*prove it.*another name\. The product's own name and ID stay/s);
  assert.deepEqual(c.chipLabels(), ["It's ours", 'Use another name']);
  return { c, starts: flow.starts };
}

test('"It\'s ours": the chat gives a code, says who posts it where, and asks about protection before the check', async () => {
  const { c, starts } = await atExistingRepo();
  try {
    await c.click("It's ours");
    assert.match(c.lastSaid(), /fleet-owner-pantry-[0-9a-f]{32}.*admin permission on acme\/pantry opens a new issue there.*works once, only for this product, this repo and you/s);
    await c.click("It's posted, check it");
    assert.match(c.lastSaid(), /Should Flo protect the default branch of acme\/pantry\?/);
    assert.equal(starts.length, 1, 'nothing is checked before the answer');
    await c.click('No, leave it as it is');
    assert.deepEqual(starts[1], { prove: true, repoName: 'pantry', protect: false });
    assert.ok(c.messages().includes('Flo onboarded Pantry on acme/pantry.'), c.messages().join('\n'));
  } finally { c.close(); }
});

test('"Use another name": the chat takes a repo name only, and the product keeps its own', async () => {
  const { c, starts } = await atExistingRepo();
  try {
    await c.click('Use another name');
    assert.match(await c.fill('acme/pantry-app'), /^Just the repo name/);
    assert.equal(await c.fill('pantry-app'), '');
    assert.deepEqual(starts[1], { prove: false, repoName: 'pantry-app', protect: false });
    const p = (await c.registry.get('pantry'))!;
    assert.deepEqual([p.productId, p.name], ['pantry', 'Pantry']);
    assert.ok(c.messages().includes('Flo onboarded Pantry on acme/pantry-app.'), c.messages().join('\n'));
  } finally { c.close(); }
});

test('where the person creates the repo on GitHub, the chat leads there after saving', async () => {
  const kept = JSON.parse(oldProductSession) as { a: Record<string, unknown>; step: string };
  Object.assign(kept.a, { kind: 'new', plannedRepo: 'acme/pantry', techLead: 'user:admin', pm: 'user:admin' });
  kept.step = 'recap';
  const c = await startChat({
    mode: 'product', admin: false, saved: complete, storedRaw: { 'portal-product-setup:user:admin': JSON.stringify(kept) },
    intercept: async (path, init, response) => (path === '/portal-api/products' && init.method === 'POST'
      ? Response.json({ product: { productId: 'pantry', name: 'Pantry', kind: 'new' }, flowRun: null, repoQuestion: null, githubStepUrl: '/ui/products/pantry/github' }, { status: 201 }) : response),
  });
  try {
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.match(c.lastSaid(), /^Saved! Pantry is registered\. One thing is left: create its repo on GitHub as yourself/);
    assert.deepEqual(c.chipLabels(), ['Continue']);
    await c.click('Continue');
    assert.equal(c.location.href, '/ui/products/pantry/github');
  } finally { c.close(); }
});

test('several repos in one answer: no question about their rules and no code, and the chat leads to the page that connects them', async () => {
  const kept = JSON.parse(oldProductSession) as { a: Record<string, unknown>; step: string };
  Object.assign(kept.a, { kind: 'existing', repos: [] });
  kept.step = 'code';
  const c = await startChat({
    mode: 'product', admin: false, saved: complete, repoCheck: { repo: 'x', signIn: true }, storedRaw: { 'portal-product-setup:user:admin': JSON.stringify(kept) },
    intercept: async (path, init, response) => (path === '/portal-api/products' && init.method === 'POST'
      ? Response.json({ product: { productId: 'pantry', name: 'Pantry', kind: 'existing' }, flowRun: null, repoQuestion: { kind: 'prove', repo: 'acme/web' }, connectUrl: '/ui/products/pantry/github', githubStepUrl: '/ui/products/pantry/github' }, { status: 201 }) : response),
  });
  try {
    assert.match(await c.fill('acme/web, nonsense'), /A repo is owner\/name/);
    assert.match(await c.fill(Array.from({ length: 11 }, (_, i) => `acme/r${i}`).join(', ')), /A product can have at most 10 repos\./);
    assert.equal(await c.fill('https://github.com/acme/web, acme/api, Acme/Web'), '');
    assert.ok(c.messages().some((m) => /you connect acme\/web, acme\/api on GitHub with one sign-in\. Their branch rules stay as they are/.test(m)), c.messages().join('\n'));
    assert.ok(!c.messages().some((m) => /Should Flo protect/.test(m)));
    await pickPeopleAndSave(c);
    assert.deepEqual([savedProduct(c).repos, savedProduct(c).protectBranch], [['acme/web', 'acme/api'], false]);
    assert.match(c.lastSaid(), /^Saved! Pantry is registered\. One thing is left: connect acme\/web, acme\/api on GitHub/);
    await c.click('Continue');
    assert.equal(c.location.href, '/ui/products/pantry/github');
  } finally { c.close(); }
});

test('a stuck check of a repo is no dead end: the chat goes on to a new code or another repo; a running one is waited for', async () => {
  for (const state of ['stuck', 'running'] as const) {
    const registry = new InMemoryProductRegistry();
    await registry.register({ name: 'Pantry', kind: 'existing', repos: [], reposToProve: ['acme/pantry'], techLead: 'user:admin', pm: 'user:admin' });
    await registry.recordFlowRun('pantry', { runId: 'run-1', state, progress: 'Flo is checking.', startedBy: 'user:admin', purpose: 'onboarding' });
    const c = await startChat({ mode: 'product', admin: false, saved: complete, search: '?repo=pantry', registry });
    try {
      if (state === 'running') { assert.deepEqual(c.chipLabels(), ['See how it went']); continue; }
      assert.deepEqual(c.chipLabels(), ['See how it went', 'Try again or use another repo']);
      await c.click('Try again or use another repo');
      assert.deepEqual(c.chipLabels(), ['Get a code', 'Use another repo']);
      await c.click('Use another repo');
      await c.fill('acme/larder');
      assert.deepEqual((await registry.get('pantry'))!.reposToProve, ['acme/larder']);
      assert.match(c.lastSaid(), /acme\/larder/);
    } finally { c.close(); }
  }
});

test('the product page\'s link asks the same question again, and tells someone outside the team nothing', async () => {
  const flow = stoppingFlow();
  for (const owner of ['user:admin', 'user:someone']) {
    const registry = new InMemoryProductRegistry();
    flow.use(registry);
    const product = await registry.register({ name: 'Pantry', kind: 'new', repos: [], techLead: owner, pm: owner });
    await flow.runner.start({ product, authorization: { principal: owner, sessionId: 's' }, defaults: {} });
    const c = await startChat({ mode: 'product', admin: false, saved: complete, search: '?repo=pantry', registry });
    try {
      if (owner === 'user:admin') assert.deepEqual(c.chipLabels(), ["It's ours", 'Use another name']);
      else assert.equal(c.lastSaid(), "I can't open that product. Only the people on its team can.");
    } finally { c.close(); }
  }
});

// Review fixes for #266.
test('when Flo\'s permission cannot be read now, the test product keeps the links saved on her run', async () => {
  const was = await startChat({
    saved: complete, search: '?testproduct=1',
    flowRun: () => ({ runId: 'run-1', state: 'failed', progress: 'x', purpose: 'onboarding', onboarding: { planned, report: { stopped: 'app_cannot_create_repos' }, permission: help as never } }),
    testProduct: (b) => ({ ...b, setupPermission: null }),
  });
  try {
    await was.click("Create the fleet's test product");
    assert.deepEqual(hrefs(was), help.links.slice(0, 2).map((l) => l.url), was.messages().join('\n'));
  } finally { was.close(); }
  // A current answer that Flo holds the permission replaces an old request to add it.
  const c = await startChat({
    saved: complete, search: '?testproduct=1',
    flowRun: () => ({ runId: 'run-1', state: 'failed', progress: 'x', purpose: 'onboarding', onboarding: { planned, report: { stopped: 'app_cannot_create_repos' }, permission: help as never } }),
    testProduct: (b) => ({ ...b, setupPermission: null, mayCreateRepos: true }),
  });
  try {
    await c.click("Create the fleet's test product");
    assert.deepEqual(hrefs(c), []);
  } finally { c.close(); }
});

test('the test product step shows Fleet readiness, and a followed failure removes the earlier Thanos note', async () => {
  const registry = new InMemoryProductRegistry();
  const timers: Array<() => unknown> = [];
  let ended = false;
  const flowRunner: FlowRunner = {
    async start(input) {
      const run: FlowRunRecord = { runId: 'run-1', state: 'running', progress: 'Flo is starting.', startedBy: input.authorization.principal, purpose: 'onboarding', onboarding: { planned } };
      await registry.recordFlowRun(input.product.productId, run);
      return run;
    },
    async refreshRun(r) { return ended ? { ...r, state: 'failed', failure: 'The model failed.' } : r; },
  };
  const c = await startChat({ saved: complete, search: '?testproduct=1', registry, timers, flowRunner });
  try {
    assert.equal(c.p.document.getElementById('flow-step')!.textContent, 'Fleet readiness');
    await c.click("Create the fleet's test product");
    assert.ok(c.messages().some((m) => /Thanos still needs/.test(m)));
    ended = true;
    await timers.shift()!();
    await c.settle();
    assert.ok(c.messages().some((m) => m.includes('The model failed.')), c.messages().join('\n'));
    assert.ok(!c.messages().some((m) => /Thanos still needs/.test(m)), c.messages().join('\n'));
  } finally { c.close(); }
});

test('after Flo succeeds, the main button is the first pending readiness action', async () => {
  for (const pending of ['both', 'signin', 'cody', 'none', 'unchecked', 'teams'] as const) {
    const environment = { recorded: true, environment: { cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'dev', credentialRef: 'env:THANOS' } };
    const c = await startChat({
      saved: complete, search: '?testproduct=1',
      flowRun: () => ({ runId: 'run-1', state: 'succeeded', progress: 'x', result: 'Done.', purpose: 'onboarding' }),
      testProduct: (b) => ({ ...b, environment }),
      intercept: async (path, _init, response) => {
        if (path !== '/portal-api/guided-setup' || !response.ok) return response;
        const b = await response.json() as { readiness: Array<{ id: string }>; fleetTestProduct?: unknown };
        return Response.json({ ...b, fleetTestProduct: undefined, readiness: [
          { id: 'github-apps', label: 'GitHub Apps', state: 'ready' },
          ...(pending === 'both' ? [{ id: 'agent-jobs', label: 'CI jobs', state: 'missing', canAllow: true }] : []),
          ...(pending === 'signin' || pending === 'teams' ? [{ id: 'github-sign-in', label: 'GitHub sign-in', state: 'not-ready' }] : []),
          ...(pending === 'unchecked' ? [{ id: 'github-sign-in', label: 'GitHub sign-in', state: 'not-checked' }] : []),
          ...(pending === 'teams' ? [{ id: 'setup-approval', label: 'Teams', state: 'not-ready', canAllow: true }] : []),
          ...(pending !== 'none' ? [{ id: 'cody-workspace', label: 'Cody', state: 'missing', needs: ['repos'] }] : []),
        ] });
      },
    });
    try {
      await c.click("Create the fleet's test product");
      const primary = c.chipEls().filter((x) => x.classList.contains('primary')).map((x) => x.textContent);
      const want = pending === 'both' ? 'Let Tessa and Thanos start their CI jobs' : pending === 'signin' ? 'Set up the GitHub sign-in for product teams' : pending === 'cody' || pending === 'unchecked' ? "Let Cody work in the products' repos" : pending === 'teams' ? 'Give each product its own team' : 'Next: set up a product';
      assert.deepEqual(primary, [want], c.chipLabels().join(' | '));
    } finally { c.close(); }
  }
});

test('going back from the test product opens fleet readiness, not the configuration questions', async () => {
  const direct = await startChat({ search: '?readiness=1' });
  try {
    assert.ok(direct.p.log.textContent.includes('Here is where fleet setup stands.'), direct.p.log.textContent);
  } finally { direct.close(); }

  const registry = new InMemoryProductRegistry();
  await registry.register({ productId: 'fleet-test-product', fleetTest: true, name: 'Fleet test product', kind: 'existing', repos: ['acme/fleet-test-product'], techLead: 'user:admin', pm: 'user:admin' } as never);
  await registry.recordFlowRun('fleet-test-product', { runId: 'run-1', state: 'succeeded', progress: 'Flo finished.', startedBy: 'user:admin', purpose: 'onboarding' });
  const c = await startChat({
    mode: 'product', saved: complete, search: '?repo=fleet-test-product', registry,
    intercept: async (path, init, response) => {
      if (path.endsWith('/repo') && init.method === 'POST') return Response.json({});
      if (path === '/portal-api/products/fleet-test-product' && response.ok) {
        const b = await response.json() as Record<string, unknown>;
        return Response.json({ ...b, repoQuestion: { kind: 'protect', repo: 'acme/fleet-test-product' } });
      }
      return response;
    },
  });
  try {
    await c.click('Leave the repo as it is');
    assert.deepEqual(c.chipLabels(), ['Next: back to fleet setup'], c.messages().join('\n'));
    await c.click('Next: back to fleet setup');
    assert.equal(c.location.href, '/ui/setup?readiness=1');
  } finally { c.close(); }
});

test('a new product whose pre-check stops Flo shows that failure once', async () => {
  const kept = JSON.parse(oldProductSession) as { a: Record<string, unknown>; step: string };
  Object.assign(kept.a, { kind: 'new', repos: [], name: 'Notes', scope_id: 'notes', techLead: 'user:admin', pm: 'user:admin' });
  kept.step = 'recap';
  const c = await startChat({
    mode: 'product', saved: complete, storedRaw: { 'portal-product-setup:user:admin': JSON.stringify(kept) },
    flowRun: () => ({ runId: '', state: 'failed', progress: 'Flo was not started.', failure: 'Flo was not started for this test.', purpose: 'onboarding', onboarding: { planned, report: { stopped: 'app_cannot_create_repos' }, permission: help as never } }),
  });
  try {
    c.recap().querySelector('button.save')!.click();
    await c.settle();
    assert.equal(c.messages().filter((m) => m.includes('Flo was not started for this test.')).length, 1, c.messages().join('\n'));
    assert.equal(c.messages().filter((m) => m.includes(help.text)).length, 1, c.messages().join('\n'));
    assert.ok(c.chipLabels().includes('Start Flo again'), c.chipLabels().join(' | '));
  } finally { c.close(); }
});

test('giving many products their team: the page shows how far it is until it has ended, and an approval that was withdrawn says what still works', async () => {
  const timers: Array<() => unknown> = [];
  let going: { done: number; total: number } | undefined;
  let view: Record<string, unknown> = { state: 'approved', message: '', perDay: 20, approvedBy: 'user:admin', approvedAt: '2026-12-31T10:00:00Z', missing: [], cody: true, agents: [] };
  const c = await startChat({ saved: complete, search: '?teams=1', timers, intercept: (path, init, res) => {
    if (path !== '/portal-api/setup-approval') return res;
    if (init.method === 'PUT') going = { done: 3, total: 40 };
    return Response.json(init.method === 'PUT' ? { message: 'Approved.' } : { ...view, ...(going ? { going } : {}) });
  } });
  try {
    await c.fill('30');
    assert.equal(c.lastSaid(), 'Giving each product its team: 3 of 40 done. It goes on when you leave this page.');
    assert.deepEqual(c.chipLabels(), ['Back to fleet readiness']);
    going = { done: 25, total: 40 };
    await timers.shift()!();
    assert.match(c.lastSaid(), /25 of 40 done/);
    going = undefined;
    await timers.shift()!();
    await c.settle();
    assert.equal(timers.length, 0, 'it has ended, so nothing is asked again');
    assert.ok(c.chipLabels().includes('Withdraw the approval'), c.chipLabels().join());
    view = { ...view, state: 'none', approvedBy: undefined, message: 'There is no approval now. Products that have their team keep it.' };
    await c.click('Withdraw the approval');
    assert.match(c.lastSaid(), /so does another repo or another person/);
    await c.click('Withdraw');
    assert.ok(c.messages().includes('There is no approval now. Products that have their team keep it.'));
  } finally { c.close(); }
});

test('the chat about an idea shows what the portal keeps: a question with a text field, the summary with two answers, and the map', async () => {
  const at = '2027-01-04T10:00:00.000Z';
  const summary = { version: 1, at, summary: { title: 'Show members their late books', who: 'Members', can: ['See the books they have late'], notIncluded: [], doneWhen: ['A member sees them'] } };
  const said = [{ from: 'person', who: 'tester', text: 'A page for late books.', at }, { from: 'flo', text: 'Who should see it?', at }];
  const view = (step: string, actions: string[], more: Record<string, unknown> = {}) => ({ productId: 'library', productName: 'Library', step, actions, messages: said, ...more });
  let next: unknown = view('start', ['say'], { messages: [] });
  let status = 200;
  const timers: Array<() => unknown> = [];
  const c = await startChat({ mode: 'idea', product: 'library', timers, intercept: (path, _init, res) => (path === '/portal-api/products/library/chat' ? Response.json(next, { status }) : res) });
  const field = () => c.p.answers.querySelector('textarea');
  const posts = () => c.bodies.filter((b) => b.path.endsWith('/chat')).map((b) => b.body);
  const send = async (text: string) => { field()!.value = text; c.p.answers.querySelector('form.nameform')!.dispatch('submit'); await c.settle(); };
  try {
    assert.match(c.lastSaid(), /What do you need for Library\? Tell me in your own words\./);
    await send('  ');
    assert.deepEqual(posts(), [], 'nothing is sent without words');
    next = view('flo', [], { messages: said.slice(0, 1) });
    await send('A page for late books.');
    assert.deepEqual(posts(), [{ action: 'say', message: 'A page for late books.' }]);
    assert.match(c.lastSaid(), /Flo is thinking/);
    assert.equal(field(), null, 'no second message while she thinks');
    next = view('person', ['say', 'new']);
    await timers.at(-1)!(); await c.settle();
    assert.equal(c.lastSaid(), 'Who should see it?');
    assert.match(c.p.log.textContent, /tester\s*A page for late books\./, 'whose message it is');
    // Somebody else on the team may write too: the page looks now and then, and what is typed stays.
    field()!.value = 'Memb';
    await timers.at(-1)!(); await c.settle();
    assert.equal(field()!.value, 'Memb');
    next = view('person', ['say', 'new'], { messages: [...said, { from: 'person', who: 'user:sam', text: 'Staff too.', at }, { from: 'flo', text: 'Which staff?', at }] });
    await timers.at(-1)!(); await c.settle();
    assert.match(c.p.log.textContent, /user:sam\s*Staff too\./);
    assert.deepEqual([c.lastSaid(), field()!.value], ['Which staff?', 'Memb']);
    // A refused message stays in its field.
    status = 400; next = { error: 'secret_rejected', errors: ['That looks like it holds a password.'], chat: view('person', ['say', 'new']) };
    await send('Members.');
    assert.equal(field()!.value, 'Members.');
    assert.match(c.lastSaid(), /holds a password/);
    status = 200; next = view('summary', ['confirm', 'change', 'say', 'new'], { messages: [...said, { from: 'flo', text: 'Here is what I understood:', at, summary }] });
    await send('Members.');
    const box = c.p.log.querySelectorAll('div.recap').at(-1)!;
    assert.deepEqual(box.querySelectorAll('dt').map((d) => d.textContent), ['Who it is for', 'What they can do', 'Not included', 'Done when']);
    assert.deepEqual(box.querySelectorAll('dd').map((d) => d.textContent), ['Members', 'See the books they have late', 'Nothing was named', 'A member sees them']);
    assert.deepEqual(c.chipLabels(), ['That\'s right', 'Change it']);
    next = view('person', ['say', 'new'], { messages: [...said, { from: 'person', who: 'tester', text: 'Change it', at }, { from: 'flo', text: 'What should I change?', at }] });
    await c.click('Change it');
    assert.deepEqual(posts().at(-1), { action: 'change', version: 1 });
    next = view('summary', ['confirm', 'change', 'say', 'new'], { messages: [...said, { from: 'flo', text: 'Here is what I understood:', at, summary }] });
    await send('Nothing.');
    next = view('archie', ['retry', 'new'], { archie: { state: 'failed', text: 'Archie could not draw the map this time. Press "Try again".', maps: [] } });
    await c.click('That\'s right');
    assert.deepEqual(posts().at(-1), { action: 'confirm', version: 1 });
    assert.deepEqual(c.chipLabels(), ['Try again', 'Start a new idea']);
    next = view('archie', ['new'], { archie: { state: 'running', text: 'Archie is drawing your map. It will be on this page.', maps: [] } });
    await c.click('Try again');
    assert.deepEqual(posts().at(-1), { action: 'retry' });
    next = view('archie', ['new'], { archie: { state: 'succeeded', text: 'Archie has drawn your map.', maps: [{ title: 'Late books', href: '/ui/products/library/maps/epic-1' }] } });
    await timers.at(-1)!(); await c.settle();
    assert.match(c.lastSaid(), /Draft intent map "Late books"/);
    await c.click('Start a new idea');
    next = view('flo', [], { messages: [{ ...said[0], text: 'Renew a book.', at: '2027-01-05T10:00:00.000Z' }] });
    await send('Renew a book.');
    assert.deepEqual(posts().at(-1), { action: 'new', message: 'Renew a book.' });
  } finally { await c.close(); }
});

test('the look at the idea chat does nothing while a message is being sent, so the sent words do not come back', async () => {
  const at = '2027-01-04T10:00:00.000Z';
  const view = (step: string, actions: string[], texts: string[]) => ({ productId: 'library', productName: 'Library', step, actions, messages: texts.map((text) => ({ from: 'flo', text, at })) });
  let next = view('person', ['say', 'new'], ['Who is it for?']);
  let hold: Promise<void> | undefined;
  const timers: Array<() => unknown> = [];
  const c = await startChat({ mode: 'idea', product: 'library', timers, intercept: async (path, init, res) => {
    if (path !== '/portal-api/products/library/chat') return res;
    const answer = next;
    if (init.method === 'POST') await hold;
    return Response.json(answer);
  } });
  const field = () => c.p.answers.querySelector('textarea')!;
  try {
    let release = () => {};
    hold = new Promise<void>((r) => { release = r; });
    next = view('flo', [], ['Who is it for?']);
    field().value = 'Members.';
    c.p.answers.querySelector('form.nameform')!.dispatch('submit');
    await new Promise((r) => setTimeout(r, 20));
    // The portal has the message already and says Flo is thinking.
    next = view('flo', [], ['Who is it for?', 'Members.']);
    void timers.at(-1)!();
    await new Promise((r) => setTimeout(r, 50));
    release();
    await c.settle();
    next = view('person', ['say', 'new'], ['Who is it for?', 'And staff?']);
    await timers.at(-1)!(); await c.settle();
    assert.equal(field().value, '');
  } finally { c.close(); }
});
