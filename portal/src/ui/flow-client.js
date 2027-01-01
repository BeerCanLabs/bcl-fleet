// Flo's guided setup chat. Fixed questions, no model. Every answer is a structured control:
// buttons, pick lists, multi-selects, a confirm button, or a labelled name field for one name.
// There is no free-text answer box. Only the chat about an idea (the last part of this file) has one: there Flo herself answers.
// Every portal call uses the signed-in session cookie.
(function () {
  var REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  var HANDLE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
  var ORG = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
  var SLUG = /^[a-z][a-z0-9-]{0,62}$/;
  var BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
  var BOARD = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/projects\/[1-9][0-9]{0,8}$/;
  var STEPS = ['kind', 'name', 'code', 'people'];

  function slugify(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  }
  function expand(rule, id, name) {
    return String(rule).split('{scope_id}').join(id).split('{name}').join(name).split('{SCOPE}').join(id.replace(/-/g, '').toUpperCase());
  }

  var $ = function (id) { return document.getElementById(id); };
  var log = $('flow-log'), chipsEl = $('flow-chips'), answersEl = $('flow-answers'), who = $('who');
  var bar = $('flow-bar'), stepEl = $('flow-step'), mark = document.getElementById('wordmark');
  // Two screens share this chat (docs/guided-setup.md, "Fleet setup and product onboarding are separate screens"):
  // fleet setup at /ui/setup for the fleet admin, and product onboarding at /ui/setup/product for a product team.
  // The chat about an idea is on the same page at /ui/products/<id>/chat.
  var MODE = (document.body && document.body.getAttribute && document.body.getAttribute('data-mode')) || 'fleet';
  if (MODE !== 'product' && MODE !== 'idea') MODE = 'fleet';
  var PRODUCT_PAGE = '/ui/setup/product', FLEET_PAGE = '/ui/setup?fleet=1', READINESS_PAGE = '/ui/setup?readiness=1', THANOS_PAGE = '/ui/setup/product?thanos=1';
  function goTo(path) { location.href = path; }
  var ctx = null;
  var a = freshProduct();
  var f = null; // fleet configuration draft (admin only)
  var fBase = null; // the saved settings, as JSON, that the draft started from
  var step = null, sub = null, busy = false, changing = false;

  function freshProduct() {
    return { repos: [], kind: '', name: '', purposeFor: null, purposeKind: null, scope_id: '', techLead: '', pm: '', plannedRepo: '', protectBranch: '' };
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function scroll() { log.scrollTop = log.scrollHeight; }
  function clearAsk() { log.querySelectorAll('.msg.ask').forEach(function (n) { n.classList.remove('ask'); }); }
  function markAsk() {
    clearAsk();
    var msgs = log.querySelectorAll('.msg.flow');
    for (var i = msgs.length - 1; i >= 0; i--) {
      if (!msgs[i].classList.contains('warn') && !msgs[i].classList.contains('recap')) { msgs[i].classList.add('ask'); break; }
    }
  }
  function fillMessage(b, text) {
    var list = null;
    String(text).split('\n').forEach(function (line) {
      var item = /^- (.*)$/.exec(line);
      if (item) {
        if (!list) { list = el('ul'); b.appendChild(list); }
        list.appendChild(el('li', '', item[1]));
        return;
      }
      list = null;
      if (b.childNodes.length) b.appendChild(el('br'));
      b.appendChild(document.createTextNode(line));
    });
  }
  function say(text, extra) {
    var b = el('div', 'msg flow' + (extra && extra.cls ? ' ' + extra.cls : ''));
    fillMessage(b, text);
    if (extra && extra.links) extra.links.forEach(function (l) {
      var p = el('div', 'link');
      var x = el('a', '', l.label);
      x.href = l.url;
      if (l.away) { x.setAttribute('target', '_blank'); x.setAttribute('rel', 'noopener noreferrer'); }
      p.appendChild(x);
      b.appendChild(p);
    });
    log.appendChild(b);
    scroll();
    return b;
  }
  function me(text, who) {
    clearAsk();
    var b = el('div', 'msg me', who ? '' : text);
    if (who) { b.appendChild(el('small', 'by', who)); b.appendChild(el('span', '', text)); }
    log.appendChild(b);
    scroll();
  }

  // Structured answers. chips(list) shows buttons; nameField adds a labelled field for one name.
  // Leaving a step stops following Flo's run on it.
  var following = 0;
  function clearAnswers() {
    following += 1;
    chipsEl.textContent = '';
    answersEl.querySelectorAll('.nameform').forEach(function (n) { n.remove(); });
  }
  function chips(list) {
    clearAnswers();
    (list || []).forEach(function (c) {
      var b = el('button', 'chip' + (c.cls ? ' ' + c.cls : ''), c.label);
      b.type = 'button';
      b.setAttribute('data-answer', c.value !== undefined ? String(c.value) : c.label);
      if (c.pressed !== undefined) b.setAttribute('aria-pressed', c.pressed ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (busy) return;
        if (!c.silent) me(c.said || c.label);
        Promise.resolve(c.go()).catch(function () { say('Something went wrong on my side. Pick that again.'); busy = false; });
      });
      chipsEl.appendChild(b);
    });
    scroll();
  }
  var SECRET_SHAPES = [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/, /\b(AKIA|ASIA)[A-Z0-9]{16}\b/,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, /\bAIza[0-9A-Za-z_-]{35}\b/, /\bya29\.[0-9A-Za-z_-]{20,}\b/, /\bsk-[A-Za-z0-9_-]{20,}\b/,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i];
  function looksSecret(v) { return SECRET_SHAPES.some(function (re) { return re.test(String(v || '')); }); }
  function nameField(opts) {
    var form = el('form', 'nameform');
    form.setAttribute('autocomplete', 'off');
    var id = 'name-' + Math.random().toString(36).slice(2, 8);
    var label = el('label', '', opts.label);
    label.htmlFor = id;
    var input = el('input');
    input.id = id;
    input.type = 'text';
    input.maxLength = opts.max || 100;
    if (opts.placeholder) input.placeholder = opts.placeholder;
    input.setAttribute('data-name-field', opts.label);
    var btn = el('button', '', opts.button || 'Use this');
    btn.type = 'submit';
    var err = el('div', 'err');
    err.hidden = true;
    form.appendChild(label);
    form.appendChild(input);
    form.appendChild(btn);
    form.appendChild(err);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (busy) return;
      var v = input.value.trim();
      if (opts.stripAt) v = v.replace(/^@/, '');
      if (opts.repo) v = v.replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/$/, '');
      // A secret-shaped value is refused here, before it is shown in the chat, and is cleared from the field.
      if (looksSecret(v)) { input.value = ''; err.textContent = 'That looks like a secret, so it was refused. Enter only a name or a reference, never a credential itself.'; err.hidden = false; return; }
      var problem = !v ? 'Enter ' + opts.label.toLowerCase() + '.' : (opts.check ? opts.check(v) : '');
      if (problem) { err.textContent = problem; err.hidden = false; return; }
      me(v);
      Promise.resolve(opts.go(v)).catch(function () { say('Something went wrong on my side. Try that again.'); busy = false; });
    });
    answersEl.appendChild(form);
    scroll();
  }
  function tick(key, done) {
    var li = document.querySelector('[data-check="' + key + '"]');
    if (li) li.classList.toggle('done', !!done);
  }
  var STATE_TEXT = {
    done: 'Done', missing: 'Missing', answered: 'Answered', 'not-answered': 'Not answered yet',
    'partly-configured': 'Partly configured', 'not-configured': 'Not configured', 'not-checked': 'Not checked yet',
    ready: 'Ready', 'not-reachable': 'Not reachable', 'not-set-up': 'Not set up', 'not-ready': 'Not ready',
  };
  function paintFleetCard() {
    var card = $('fleet-card');
    if (!card) return;
    if (!ctx || !ctx.isAdmin || !ctx.readiness) { card.hidden = true; return; }
    card.hidden = false;
    paintFleetSteps();
    ctx.readiness.forEach(function (r) {
      var li = card.querySelector('[data-fleet="' + r.id + '"]');
      if (!li) return;
      var done = isDone(r);
      li.classList.toggle('done', done);
      var b = li.querySelector('button.step-link');
      if (!b) {
        var label = li.textContent || r.label;
        li.textContent = '';
        b = el('button', 'step-link', label);
        b.type = 'button';
        b.addEventListener('click', function () {
          if (busy) return;
          me(label);
          Promise.resolve(openStep(r.id)).catch(function () { say('Something went wrong on my side. Pick that again.'); busy = false; });
        });
        li.appendChild(b);
      }
      b.setAttribute('title', (STATE_TEXT[r.state] || r.state) + ': open this step');
      b.setAttribute('aria-label', b.textContent + ', ' + (STATE_TEXT[r.state] || r.state));
    });
  }
  // The same list a fleet admin's AI reads (GET /api/setup/status).
  function paintFleetSteps() {
    var ul = $('fleet-steps');
    var steps = ctx.steps || [];
    if (!ul || !steps.length) return;
    ul.hidden = false;
    ul.textContent = '';
    var done = steps.filter(function (s) { return s.state === 'done'; }).length;
    if ($('fleet-heading')) $('fleet-heading').textContent = 'Fleet setup: ' + done + ' of ' + steps.length + ' done';
    steps.forEach(function (s) {
      var li = el('li', s.state);
      li.setAttribute('data-step', s.id);
      var b = el('button', 'step-link', s.title);
      b.type = 'button';
      b.setAttribute('title', s.state + (s.why ? ': ' + s.why : ''));
      b.setAttribute('aria-label', s.title + ', ' + s.state);
      b.addEventListener('click', function () {
        if (busy) return;
        me(s.title);
        Promise.resolve(openFleetStep(s.id)).catch(function () { say('Something went wrong on my side. Pick that again.'); busy = false; });
      });
      li.appendChild(b);
      ul.appendChild(li);
    });
  }
  // The portal's own pages have a button of their own. A page of the factory, such as the chat with Thanos, is opened also when the step is blocked.
  function opensElsewhere(s) {
    var link = s.link || '';
    return /^https?:\/\/[^/]+\/\?view=/.test(link) || (s.state === 'next' && /^https?:/.test(link) && link.indexOf(location.origin + '/') !== 0);
  }
  var STEP_WHO = { 'GitHub owner': 'an owner of the GitHub organization', 'fleet admin': 'a fleet admin' };
  async function openFleetStep(id) {
    clearAnswers();
    await refreshContext();
    var s = (ctx.steps || []).filter(function (x) { return x.id === id; })[0];
    if (!s) return showReadiness();
    var now = s.why ? s.why + (s.waitSeconds ? ' Look again in ' + (s.waitSeconds < 60 ? s.waitSeconds + ' seconds.' : s.waitSeconds < 120 ? 'a minute.' : Math.round(s.waitSeconds / 60) + ' minutes.') : '') : s.state === 'later' ? 'An earlier step comes first.' : s.state === 'done' ? 'Done.' : (s.click || '');
    say(s.title + ': ' + s.state + '.\n' + now + (s.state === 'done' || s.state === 'working' ? '' : '\nWho does it: ' + (STEP_WHO[s.who] || s.who) + (s.ai === 'when told' ? ', or their AI when told to.' : '.')),
      { cls: s.state === 'blocked' ? 'warn' : '', links: opensElsewhere(s) ? [{ label: 'Open', url: s.link, away: true }] : [] });
    var key = stepKey(s);
    var list = [];
    if (key && NEXT_STEPS[key].go && s.state !== 'later' && s.state !== 'blocked' && s.state !== 'working') list.push({ label: (s.state === 'done' ? 'Look at it or change it' : 'Do it now'), cls: 'primary', go: NEXT_STEPS[key].go });
    list.push(backToReadiness());
    stepChips(list);
  }
  function isDone(r) { return r.state === 'done' || r.state === 'answered' || r.state === 'ready'; }
  function readinessItem(id) { return (ctx.readiness || []).filter(function (x) { return x.id === id; })[0]; }
  function progress(key) {
    if (!stepEl || !bar) return;
    if (String(key).indexOf('fleet') === 0 || key === 'start' || key === 'readiness') {
      stepEl.textContent = key === 'readiness' ? 'Fleet readiness' : 'Fleet setup';
      bar.style.width = key === 'readiness' ? '100%' : '50%';
      return;
    }
    var i = STEPS.indexOf(key);
    if (i < 0) {
      stepEl.textContent = key === 'saved' ? 'Saved' : 'Ready to save';
      bar.style.width = '100%';
      return;
    }
    stepEl.textContent = 'Step ' + (i + 1) + ' of ' + STEPS.length;
    bar.style.width = Math.round(((i + 1) / STEPS.length) * 100) + '%';
  }
  function paintBrand(company) {
    if (!mark) return;
    var name = String(company || '').trim();
    mark.textContent = '';
    if (!name) {
      mark.appendChild(document.createTextNode('Product portal'));
      return;
    }
    mark.appendChild(el('span', 'co', name));
    var sep = el('span', 'sep', '|');
    sep.setAttribute('aria-hidden', 'true');
    mark.appendChild(sep);
    mark.appendChild(el('span', 'portal', 'Product portal'));
  }
  // Each screen keeps its own answers for the browser session.
  function storeKey() { return (MODE === 'product' ? 'portal-product-setup:' : 'portal-setup:') + ((ctx && ctx.principal) || ''); }
  // Product answers (and a product's Thanos environment answers) kept under fleet setup's key, from before the two
  // screens were split, move to product onboarding's key so they are resumed there, never lost.
  function isProductStep(s) { return !!s && (!!handlers[s] || s === 'recap' || s.indexOf('env:') === 0); }
  function moveOldProductAnswers() {
    try {
      var who = (ctx && ctx.principal) || '';
      var oldKey = 'portal-setup:' + who, newKey = 'portal-product-setup:' + who;
      var old = JSON.parse(sessionStorage.getItem(oldKey) || 'null');
      if (!old || !isProductStep(old.step)) return false;
      if (!sessionStorage.getItem(newKey)) sessionStorage.setItem(newKey, JSON.stringify({ a: old.a, step: old.step, sub: old.sub, ev: old.ev }));
      sessionStorage.removeItem(oldKey);
      return true;
    } catch (e) { return false; }
  }
  function saveAnswers() {
    try { sessionStorage.setItem(storeKey(), JSON.stringify({ a: a, step: step, sub: sub, f: f, fBase: fBase })); } catch (e) { /* private mode */ }
  }
  function loadAnswers() {
    try { return JSON.parse(sessionStorage.getItem(storeKey()) || 'null'); } catch (e) { return null; }
  }

  // `again` asks the portal not to use an answer it has shown already.
  async function api(method, path, body, again) {
    var r = await fetch(path, {
      method: method,
      credentials: 'same-origin',
      redirect: 'error',
      headers: Object.assign({ accept: 'application/json' }, body ? { 'content-type': 'application/json' } : {}, again ? { 'cache-control': 'no-cache' } : {}),
      body: body ? JSON.stringify(body) : undefined,
    });
    var j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    if (r.status === 401) {
      say('Your sign-in has expired. Sign in again to continue. Your answers are still here.', {
        links: [{ label: 'Sign in', url: '/auth/login' }],
      });
    }
    return { status: r.status, body: j };
  }
  async function refreshContext(first) {
    var r = await api('GET', '/portal-api/guided-setup', undefined, !first);
    if (r.status === 200) { ctx = r.body; paintFleetCard(); }
    return r;
  }

  // ---------------------------------------------------------------- fleet configuration (admin)

  var REGIONS = {
    aws: ['us-east-1', 'us-east-2', 'us-west-2', 'eu-west-1', 'eu-central-1'],
    gcp: ['us-central1', 'us-east1', 'us-west1', 'europe-west1'],
  };
  var CLOUD_NAMES = { aws: 'AWS', gcp: 'Google Cloud (GCP)' };
  // Only aws and gcp themselves, never a name every object inherits such as constructor or toString.
  function knownCloud(t) {
    return typeof t === 'string' && Object.prototype.hasOwnProperty.call(CLOUD_NAMES, t);
  }
  function cloudName(t) {
    return knownCloud(t) ? CLOUD_NAMES[t] : '';
  }
  // DRAFT is required: the only DRAFT answers are how the drafting table came to be. A "no DRAFT" answer saved before
  // that is read as not answered, so the chat asks for the drafting table again.
  var DRAFT_ANSWERS = ['already-adopted', 'want-to-adopt'];

  // The fleet's opinionated defaults (docs/guided-setup.md, "Fleet defaults and Advanced options"). The chat asks only
  // what the fleet can't decide; everything else starts from these and can be changed under Advanced options in the
  // recap. Saved values stay as they are: only an empty setting is filled. The server applies the same defaults.
  var FLEET_DEFAULTS = {
    environment: 'dev', repo_name_rule: '{scope_id}', repo_visibility: 'private', board_title_rule: '{name}',
    board_columns: ['Backlog', 'Ready', 'In progress', 'In review', 'Done'], jira_project_key_rule: '{SCOPE}',
  };
  function applyFleetDefaults(s) {
    if (!s.cloud) s.cloud = { target: '', region: '', environment: '' };
    if (!s.new_product) s.new_product = {};
    if (!s.draft) s.draft = { answer: '', drafting_table: '' };
    if (!s.repo_creation) s.repo_creation = { who: '' };
    if (!s.thanos) s.thanos = { deploys: '' };
    // The answer and the drafting table go together; either one without the other is not answered (as the server reads it).
    if (DRAFT_ANSWERS.indexOf(s.draft.answer) < 0 || !s.draft.drafting_table) s.draft = { answer: '', drafting_table: '' };
    var n = s.new_product;
    if (!s.cloud.environment) s.cloud.environment = FLEET_DEFAULTS.environment;
    if (!n.repo_name_rule) n.repo_name_rule = FLEET_DEFAULTS.repo_name_rule;
    if (!n.repo_visibility) n.repo_visibility = FLEET_DEFAULTS.repo_visibility;
    if (!n.board_title_rule) n.board_title_rule = FLEET_DEFAULTS.board_title_rule;
    if (!n.board_columns || !n.board_columns.length) n.board_columns = FLEET_DEFAULTS.board_columns.slice();
    if (!n.jira_project_key_rule) n.jira_project_key_rule = FLEET_DEFAULTS.jira_project_key_rule;
    if (!n.required_checks) n.required_checks = [];
    return s;
  }

  // A setting equal to its fleet default is saved empty, so a later change to the defaults reaches this fleet too.
  // The server fills empty settings from the defaults when it reads them (withFleetDefaults).
  function withoutFleetDefaults(s) {
    var n = s.new_product || {};
    if (s.cloud && s.cloud.environment === FLEET_DEFAULTS.environment) s.cloud.environment = '';
    ['repo_name_rule', 'repo_visibility', 'board_title_rule', 'jira_project_key_rule'].forEach(function (k) {
      if (n[k] === FLEET_DEFAULTS[k]) n[k] = '';
    });
    if ((n.board_columns || []).join('|') === FLEET_DEFAULTS.board_columns.join('|')) n.board_columns = [];
    return s;
  }

  // The questions the chat asks: only what the fleet can't decide.
  function fleetQuestions() {
    return ['company', 'cloud', 'region', 'org', 'repoCreators', 'boardTool', 'draftingTable', 'thanos'];
  }
  // The fleet defaults, shown under Advanced options in the recap and never asked unless the admin picks Change.
  function advancedQuestions() {
    var q = ['environment', 'repoRule', 'visibility', 'template', 'branch', 'checks'];
    if (f.new_product.backlog_tool === 'jira') q.push('jiraKey');
    else q.push('boardTitle', 'boardColumns', 'boardCopy');
    return q;
  }
  var openAdvanced = false;
  function fleetNext(after) {
    if (changing) { changing = false; return fleetRecap(); }
    var qs = fleetQuestions();
    var i = qs.indexOf(after);
    if (i < 0 || i === qs.length - 1) return fleetRecap();
    askFleet(qs[i + 1]);
  }
  function askFleet(key) {
    step = 'fleet:' + key;
    sub = null;
    progress('fleet');
    saveAnswers();
    FLEET[key].ask();
    markAsk();
  }
  function keepButton(value, label, go) {
    return value ? [{ label: 'Keep "' + (label || value) + '"', value: value, cls: 'keep', go: go }] : [];
  }
  function get(path) {
    return path.split('.').reduce(function (o, k) { return o ? o[k] : undefined; }, f);
  }
  function set(path, v) {
    var ks = path.split('.'), o = f;
    for (var i = 0; i < ks.length - 1; i++) o = o[ks[i]];
    o[ks[ks.length - 1]] = v;
  }
  // A question answered by picking one of a fixed set, optionally with "Keep" and a name field.
  function pickQuestion(key, path, text, options, name) {
    return {
      ask: function () {
        say(typeof text === 'function' ? text() : text);
        var cur = get(path);
        var list = keepButton(cur, name && name.keepLabel ? name.keepLabel(cur) : cur, function () { fleetNext(key); });
        options().forEach(function (o) {
          if (cur && o.value === cur) return;
          list.push({ label: o.label, value: o.value, go: function () { set(path, o.value); if (o.after) o.after(); fleetNext(key); } });
        });
        (name && name.extra ? name.extra() : []).forEach(function (c) { list.push(c); });
        chips(list);
        if (name && name.field) nameField({ label: name.field, check: name.check, repo: name.repo, go: function (v) { set(path, v); fleetNext(key); } });
        markAsk();
      },
    };
  }
  function listPick(values, go, exclude) {
    return (values || []).filter(function (v) { return v && exclude.indexOf(v) < 0; }).map(function (v) {
      return { label: v, value: v, go: function () { go(v); } };
    });
  }

  // Plain words for each rule, with an example for a product named "Widget Shop" (ID widget-shop). Never a raw rule.
  function repoExample(rule) {
    return expand(rule, 'widget-shop', 'Widget Shop').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  }
  function repoRuleText(rule) {
    if (!rule) return '(not set)';
    var ex = repoExample(rule);
    if (rule === '{scope_id}') return 'Repos are named after the product ID, e.g. ' + ex;
    if (rule === '{name}') return 'Repos are named after the product name, e.g. ' + ex;
    var parts = String(rule).split('{scope_id}');
    if (parts.length === 2 && rule.indexOf('{name}') < 0) {
      var around = [];
      if (parts[0]) around.push('"' + parts[0] + '" in front');
      if (parts[1]) around.push('"' + parts[1] + '" after');
      return 'Repos are named after the product ID with ' + around.join(' and ') + ', e.g. ' + ex;
    }
    return 'Repos are named like ' + ex + ' for a product called Widget Shop';
  }
  function boardTitleText(rule) {
    if (!rule) return '(not set)';
    var ex = expand(rule, 'widget-shop', 'Widget Shop');
    if (rule === '{name}') return 'Boards are named after the product, e.g. "' + ex + '"';
    if (rule === '{scope_id}') return 'Boards are named after the product ID, e.g. "' + ex + '"';
    return 'Boards are named like "' + ex + '" for a product called Widget Shop';
  }
  function jiraKeyText(rule) {
    if (!rule) return '(not set)';
    var ex = expand(rule, 'widget-shop', 'Widget Shop');
    if (rule === '{SCOPE}') return 'Jira keys are the product ID in capitals, e.g. ' + ex;
    if (rule === '{scope_id}') return 'Jira keys are the product ID, e.g. ' + ex;
    return 'Jira keys look like ' + ex + ' for a product called Widget Shop';
  }
  var MERGE_GATE = "The fleet's own merge gate still applies: Rev's review, the jury's tally, and whatever CI the repo runs.";

  // A repo answer: owner/name as given, or a bare name, which goes in the configured GitHub organization.
  var BARE_REPO = /^[A-Za-z0-9_.-]+$/;
  function repoIn(v) {
    var s = String(v || '').trim();
    if (REPO.test(s)) return s;
    var org = f && f.new_product ? f.new_product.github_org : '';
    if (org && BARE_REPO.test(s)) return org + '/' + s;
    return '';
  }
  function repoProblem(example) {
    return function (v) {
      if (repoIn(v)) return '';
      var org = f.new_product.github_org;
      return org ? 'Enter a repo name, like ' + example + ', or owner/name.' : 'Enter owner/name, like acme/' + example + '.';
    };
  }
  function draftingTableDefault() {
    var org = f.new_product.github_org;
    var slug = slugify(f.company_name) || slugify(org);
    return org && slug ? org + '/' + slug + '-drafting-table' : '';
  }

  var FLEET = {};
  FLEET.company = {
    ask: function () {
      say('What is the company\'s name? It shows at the top of every portal page.');
      chips(keepButton(f.company_name, '', function () { fleetNext('company'); }));
      nameField({ label: 'Company name', max: 80, go: function (v) { f.company_name = v; fleetNext('company'); } });
      markAsk();
    },
  };
  // Changing the cloud can leave a region from the old cloud, so ask the region again in that case.
  function cloudChanged(c) {
    var before = f.cloud.target;
    f.cloud.target = c;
    if (before !== c && f.cloud.region && REGIONS[c] && REGIONS[c].indexOf(f.cloud.region) < 0) {
      // A change from the recap goes back to the recap once the region is answered.
      f.cloud.region = '';
      return askFleet('region');
    }
    fleetNext('cloud');
  }
  FLEET.cloud = {
    ask: function () {
      say('Which cloud does the fleet use for new products?');
      var cur = f.cloud.target;
      // A saved cloud target other than aws or gcp is not offered as Keep: it can no longer be saved.
      var list = knownCloud(cur) ? keepButton(cur, CLOUD_NAMES[cur], function () { fleetNext('cloud'); }) : [];
      ['aws', 'gcp'].forEach(function (c) {
        if (c === cur) return;
        list.push({ label: CLOUD_NAMES[c], value: c, go: function () { cloudChanged(c); } });
      });
      chips(list);
      markAsk();
    },
  };
  FLEET.region = pickQuestion('region', 'cloud.region', 'Which region should new products use by default?', function () {
    var t = f.cloud.target;
    return (REGIONS[t] || [].concat(REGIONS.aws, REGIONS.gcp)).map(function (r) { return { label: r, value: r }; });
  }, { field: 'Another region', check: function (v) { return SLUG.test(v) ? '' : 'A region is a lowercase slug, like us-east-1.'; } });

  // After the admin names the organization, check that the fleet can reach it, through the fleet's GitHub Apps in the
  // factory (docs/guided-setup.md, "The fleet admin's GitHub organization is checked through the fleet's GitHub Apps").
  // Access is never claimed unless the factory confirmed it.
  // The organization is written into the answers only once it is accepted: after the check, or "Use anyway".
  // A drafting table in the old organization is cleared, and the new organization's one is proposed again.
  function commitOrg(v) {
    var before = f.new_product.github_org;
    f.new_product.github_org = v;
    var table = f.draft.drafting_table || '';
    var moved = !!before && before.toLowerCase() !== v.toLowerCase() && table.split('/')[0].toLowerCase() === before.toLowerCase();
    if (moved) f.draft.drafting_table = '';
    // From the recap, go straight to the drafting table again; on the first pass it is asked later anyway.
    if (moved && changing) return askFleet('draftingTable');
    fleetNext('org');
  }
  async function orgChosen(v) {
    busy = true;
    clearAnswers();
    var r = await api('GET', '/portal-api/github-org-access?org=' + encodeURIComponent(v));
    busy = false;
    var item = r.status === 200 && r.body ? r.body.item : null;
    if (!item) {
      say('I couldn\'t check ' + v + ' just now. The readiness list checks it again after you save.');
      return commitOrg(v);
    }
    if (item.state === 'ready') {
      say('The fleet can reach ' + v + ': every fleet agent\'s GitHub App is installed there. Each product team enables its own repos for the apps during product onboarding.');
      var wide = /Warning: .*/.exec(String(item.detail || ''));
      if (wide) say(wide[0], { cls: 'warn' });
      return commitOrg(v);
    }
    var why = String(item.detail || '').replace(/^Not (checked|ready)( yet)?: /, '');
    if (item.state === 'not-ready') {
      say('The fleet can\'t reach ' + v + ' yet: ' + why, { cls: 'warn' });
      say('Check the name. If it is right, install the fleet\'s GitHub Apps on ' + v + '.');
      chips([
        { label: 'Use "' + v + '" anyway', go: function () { commitOrg(v); } },
        { label: 'Enter another organization', go: function () { askFleet('org'); } },
      ]);
      markAsk();
      return;
    }
    say(/^I'll check/.test(why) ? why : 'I can\'t confirm that the fleet can reach ' + v + ' yet: ' + why + ' The readiness list shows it.');
    commitOrg(v);
  }
  FLEET.org = {
    ask: function () {
      say('In which GitHub organization should new products\' repos be created?');
      var cur = f.new_product.github_org;
      var list = keepButton(cur, '', function () { return orgChosen(cur); });
      list = list.concat(listPick(ctx.choices.orgs, function (v) { return orgChosen(v); }, [cur]));
      chips(list);
      nameField({ label: ctx.choices.orgs.length ? 'Another organization' : 'GitHub organization', check: function (v) { return ORG.test(v) ? '' : 'Just the organization name, like acme.'; },
        go: function (v) { return orgChosen(v); } });
      markAsk();
    },
  };
  // The company's own rule. The fleet suggests no answer (docs/guided-setup.md, "Who may create product repos").
  var REPO_CREATORS = { 'any-product-team': 'Any product team', 'fleet-admins': 'Fleet admins only' };
  FLEET.repoCreators = pickQuestion('repoCreators', 'repo_creation.who', 'Who at your company may create product repos? The same answer decides who may have an existing repo\'s default branch protected.', function () {
    return Object.keys(REPO_CREATORS).map(function (k) { return { label: REPO_CREATORS[k], value: k }; });
  }, { keepLabel: function (v) { return REPO_CREATORS[v]; } });
  // The approval for everything Thanos creates and deploys. The fleet suggests no answer (docs/thanos-environments.md section 3).
  var THANOS_DEPLOYS = { yes: 'Yes, Thanos may create and deploy', no: 'No, Thanos creates and deploys nothing' };
  FLEET.thanos = pickQuestion('thanos', 'thanos.deploys', 'Let Thanos create and deploy? Yes is your approval for him to create cloud infrastructure, deploy, and create or recreate the CI/CD job, for every product, also for those that are added later: in the cloud account of the fleet, or in the one recorded for a product. He does not ask again. That costs money in your cloud. A product whose own deploys are off is left alone. With no, he can still read, plan, and remove an environment when a person asks.', function () {
    return Object.keys(THANOS_DEPLOYS).map(function (k) { return { label: THANOS_DEPLOYS[k], value: k }; });
  }, { keepLabel: function (v) { return THANOS_DEPLOYS[v]; } });
  FLEET.boardTool = pickQuestion('boardTool', 'new_product.backlog_tool', 'Where does a new product\'s backlog live?', function () {
    return [{ label: 'GitHub Projects', value: 'github' }, { label: 'Jira', value: 'jira' }];
  }, { keepLabel: function (v) { return v === 'jira' ? 'Jira' : 'GitHub Projects'; } });
  // DRAFT is required, so the DRAFT questions are the drafting table and whether DRAFT is already installed in it. A repo
  // name says nothing about what is in it, so the portal asks rather than guessing from the suggested name.
  FLEET.draftingTable = {
    ask: function () {
      var proposal = draftingTableDefault();
      var cur = f.draft.drafting_table;
      var bare = proposal ? proposal.split('/')[1] : 'drafting-table';
      say('DRAFT keeps the company\'s architecture work in a repo called the drafting table.'
        + (proposal ? ' I suggest ' + proposal + '. If DRAFT is already installed in another repo, name that one instead.'
          : ' Which repo should it be? If DRAFT is already installed, name that repo.'));
      var done = function (v) {
        f.draft.drafting_table = v;
        say('Is DRAFT already installed in ' + v + '?');
        chips([
          { label: 'Yes, DRAFT is installed there', value: 'already-adopted', cls: 'primary', go: function () { f.draft.answer = 'already-adopted'; fleetNext('draftingTable'); } },
          { label: 'No, set DRAFT up there', value: 'want-to-adopt', go: function () { f.draft.answer = 'want-to-adopt'; fleetNext('draftingTable'); } },
        ]);
        markAsk();
      };
      var list = [];
      // Keep leaves the saved answer as it was.
      if (cur && cur !== proposal) list = keepButton(cur, '', function () { fleetNext('draftingTable'); });
      if (proposal) list.push({ label: (cur === proposal ? 'Keep "' : 'Use "') + proposal + '"', value: proposal, cls: 'primary',
        go: function () { if (cur === proposal && f.draft.answer) return fleetNext('draftingTable'); done(proposal); } });
      // A new drafting table becomes an existing DRAFT install once the setup step has put DRAFT in it.
      if (cur && f.draft.answer === 'want-to-adopt') {
        list.push({ label: 'DRAFT is now set up in "' + cur + '"', value: cur, go: function () { f.draft.answer = 'already-adopted'; fleetNext('draftingTable'); } });
      }
      list = list.concat(listPick(ctx.choices.repos, done, [cur, proposal]));
      chips(list);
      nameField({ label: 'Repo where DRAFT is already installed', repo: true, check: repoProblem(bare),
        go: function (v) { done(repoIn(v)); } });
      markAsk();
    },
  };

  // ---- Advanced options: reached only from Change in the recap.
  FLEET.environment = pickQuestion('environment', 'cloud.environment', 'Which environment name should new products use?', function () {
    return ['dev', 'devspace', 'test', 'staging', 'prod'].map(function (e) { return { label: e, value: e }; });
  }, { field: 'Another environment name', check: function (v) { return SLUG.test(v) ? '' : 'An environment name is a lowercase slug, like dev.'; } });
  FLEET.repoRule = pickQuestion('repoRule', 'new_product.repo_name_rule', 'How should new repos be named?', function () {
    return ['{scope_id}', 'app-{scope_id}', '{name}'].map(function (r) { return { label: repoRuleText(r), value: r }; });
  }, { keepLabel: repoRuleText });
  FLEET.visibility = pickQuestion('visibility', 'new_product.repo_visibility', 'Who should see new repos?', function () {
    return [{ label: 'Private', value: 'private' }, { label: 'Internal', value: 'internal' }, { label: 'Public', value: 'public' }];
  });
  FLEET.template = {
    ask: function () {
      say('New repos start empty. Should they start as a copy of a template repo instead?');
      var cur = f.new_product.repo_template;
      var done = function (v) { f.new_product.repo_template = v; fleetNext('template'); };
      var list = keepButton(cur, '', function () { fleetNext('template'); });
      list.push({ label: 'Start empty', value: '', cls: cur ? '' : 'primary', go: function () { done(''); } });
      list = list.concat(listPick(ctx.choices.repos, done, [cur]));
      chips(list);
      nameField({ label: 'Template repo', repo: true, check: repoProblem('template'), go: function (v) { done(repoIn(v)); } });
      markAsk();
    },
  };
  // GitHub copies a template only into a private or public repo.
  FLEET.templateOrInternal = {
    ask: function () {
      var n = f.new_product;
      say('GitHub cannot copy a template repo into an internal repo. Which one do you want?');
      var pick = function (k, v) { return function () { n[k] = v; changing = false; fleetRecap(); }; };
      chips([
        { label: 'Internal repos that start empty', go: pick('repo_template', '') },
        { label: 'Private copies of ' + n.repo_template, go: pick('repo_visibility', 'private') },
        { label: 'Public copies of ' + n.repo_template, go: pick('repo_visibility', 'public') },
      ]);
      markAsk();
    },
  };
  FLEET.branch = pickQuestion('branch', 'new_product.base_branch', 'Which branch do changes merge into?', function () {
    return [{ label: 'main', value: 'main' }, { label: 'master', value: 'master' }];
  }, {
    extra: function () {
      return f.new_product.base_branch ? [{ label: "The new repo's default branch", value: '', go: function () { f.new_product.base_branch = ''; fleetNext('branch'); } }] : [];
    },
    keepLabel: function (v) { return v; },
    field: 'Another branch name', check: function (v) { return BRANCH.test(v) ? '' : 'A branch name has no spaces.'; },
  });
  FLEET.checks = {
    ask: function () {
      say(MERGE_GATE + ' Pick any extra CI checks that must also pass before a change merges.');
      var chosen = (f.new_product.required_checks || []).slice();
      function paint() {
        var list = [];
        ['test', 'build', 'lint'].concat(chosen.filter(function (c) { return ['test', 'build', 'lint'].indexOf(c) < 0; })).forEach(function (c) {
          var on = chosen.indexOf(c) >= 0;
          list.push({ label: c, value: c, cls: on ? 'on' : '', pressed: on, silent: true, go: function () {
            if (on) chosen.splice(chosen.indexOf(c), 1); else chosen.push(c);
            paint();
          } });
        });
        list.push({ label: chosen.length ? 'Use these checks: ' + chosen.join(', ') : 'No extra checks', cls: 'primary', said: chosen.length ? chosen.join(', ') : 'No extra checks', go: function () {
          f.new_product.required_checks = chosen.slice();
          fleetNext('checks');
        } });
        chips(list);
      }
      paint();
      markAsk();
    },
  };
  FLEET.boardTitle = pickQuestion('boardTitle', 'new_product.board_title_rule', 'How should a new product\'s board be named?', function () {
    return ['{name}', '{name} board', '{scope_id}'].map(function (r) { return { label: boardTitleText(r), value: r }; });
  }, { keepLabel: boardTitleText });
  FLEET.boardColumns = {
    ask: function () {
      say('Which columns should a new board have?');
      var cur = f.new_product.board_columns || [];
      var presets = [FLEET_DEFAULTS.board_columns, ['Backlog', 'In progress', 'Done']];
      var list = [];
      if (cur.length) list.push({ label: 'Keep "' + cur.join(', ') + '"', cls: 'keep', go: function () { fleetNext('boardColumns'); } });
      presets.forEach(function (p) {
        if (p.join('|') === cur.join('|')) return;
        list.push({ label: p.join(', '), value: p.join(', '), go: function () { f.new_product.board_columns = p.slice(); fleetNext('boardColumns'); } });
      });
      chips(list);
      markAsk();
    },
  };
  FLEET.boardCopy = {
    ask: function () {
      say('This is optional. Should new boards copy their columns and fields from an existing board?');
      var cur = f.new_product.board_template_project;
      var list = keepButton(cur, '', function () { fleetNext('boardCopy'); });
      list.push({ label: 'Don\'t copy a board', value: '', cls: cur ? '' : 'primary', go: function () { f.new_product.board_template_project = ''; fleetNext('boardCopy'); } });
      chips(list);
      nameField({ label: 'Board to copy (org/projects/number)', check: function (v) { return BOARD.test(v) ? '' : 'A board is org/projects/number, like acme/projects/3.'; },
        go: function (v) { f.new_product.board_template_project = v; fleetNext('boardCopy'); } });
      markAsk();
    },
  };
  FLEET.jiraKey = pickQuestion('jiraKey', 'new_product.jira_project_key_rule', 'How should a new Jira project key be formed?', function () {
    return ['{SCOPE}', '{scope_id}'].map(function (r) { return { label: jiraKeyText(r), value: r }; });
  }, { keepLabel: jiraKeyText });

  var FLEET_LABELS = {
    company: 'Company name', cloud: 'Cloud', region: 'Cloud region', org: 'GitHub organization', repoCreators: 'Who may create product repos', boardTool: 'Backlog',
    draftingTable: 'DRAFT drafting table', thanos: 'Let Thanos create and deploy',
    environment: 'Environment', repoRule: 'Repo names', visibility: 'Repo visibility', template: 'New repos', branch: 'Base branch',
    checks: 'Required checks', boardTitle: 'Board names', boardColumns: 'Board columns',
    boardCopy: 'Copy columns and fields from an existing board (optional)', jiraKey: 'Jira project keys',
  };
  function fleetValue(key) {
    var n = f.new_product;
    switch (key) {
      case 'company': return f.company_name || '(not set)';
      case 'cloud': return cloudName(f.cloud.target) || f.cloud.target || '(not set)';
      case 'region': return f.cloud.region || '(not set)';
      case 'org': return n.github_org || '(not set)';
      case 'repoCreators': {
        var rc = f.repo_creation;
        if (!REPO_CREATORS[rc.who]) return '(not answered: only fleet admins may)';
        // Who answered belongs to the saved answer, not to one changed since.
        var was = (ctx.settings && ctx.settings.repo_creation) || {};
        return REPO_CREATORS[rc.who] + (was.who === rc.who && was.answered_by ? ' (answered by ' + was.answered_by + ' on ' + String(was.answered_at).slice(0, 10) + ')' : '');
      }
      case 'thanos': {
        var th = f.thanos;
        if (!THANOS_DEPLOYS[th.deploys]) return '(not answered: Thanos creates and deploys nothing)';
        var before = (ctx.settings && ctx.settings.thanos) || {};
        return THANOS_DEPLOYS[th.deploys] + (before.deploys === th.deploys && before.answered_by ? ' (answered by ' + before.answered_by + ' on ' + String(before.answered_at).slice(0, 10) + ')' : '');
      }
      case 'boardTool': return n.backlog_tool === 'jira' ? 'Jira' : (n.backlog_tool ? 'GitHub Projects' : '(not set)');
      case 'draftingTable': return f.draft.drafting_table
        ? f.draft.drafting_table + (f.draft.answer === 'already-adopted' ? ' (DRAFT is already installed there)' : ' (new: DRAFT is set up there)')
        : '(not set)';
      case 'environment': return f.cloud.environment ? 'New products use the ' + f.cloud.environment + ' environment' : '(not set)';
      case 'repoRule': return repoRuleText(n.repo_name_rule);
      case 'visibility': return n.repo_visibility ? 'New repos are ' + n.repo_visibility : '(not set)';
      case 'template': return n.repo_template ? 'New repos start as a copy of ' + n.repo_template : 'New repos start empty';
      case 'branch': return n.base_branch ? 'Changes merge into ' + n.base_branch : 'Changes merge into the new repo\'s default branch';
      case 'checks': return (n.required_checks || []).length
        ? 'These checks must also pass before a change merges: ' + n.required_checks.join(', ') + '. ' + MERGE_GATE
        : 'No extra required checks. ' + MERGE_GATE;
      case 'boardTitle': return boardTitleText(n.board_title_rule);
      case 'boardColumns': return (n.board_columns || []).join(', ') || '(not set)';
      case 'boardCopy': return n.board_template_project ? 'Copied from ' + n.board_template_project : 'Not copied: boards are built from the columns';
      case 'jiraKey': return jiraKeyText(n.jira_project_key_rule);
    }
    return '';
  }

  function startFleetConfig(first) {
    fBase = JSON.stringify(ctx.settings);
    f = applyFleetDefaults(JSON.parse(fBase));
    changing = false;
    openAdvanced = false;
    if (first === 'missing' && f.draft.drafting_table) {
      var open = [];
      if (!f.repo_creation.who) open.push('repoCreators');
      if (!f.thanos.deploys) open.push('thanos');
      say(open.length > 1 ? 'Two questions about the fleet have no answer yet. Everything else is saved.' : 'One question about the fleet has no answer yet. Everything else is saved.');
      // The recap asks the next one that is open.
      changing = true;
      return askFleet(open[0] || 'repoCreators');
    }
    if (first === 'missing') {
      // Everything else is saved; only the drafting table is missing (DRAFT is required).
      say('DRAFT is required, and the fleet configuration has no drafting table yet. Everything else is saved.');
      changing = true;
      return askFleet('draftingTable');
    }
    say('Let\'s set up the fleet configuration. I only ask what the fleet can\'t decide; you can change its defaults at the end.');
    askFleet('company');
  }

  // A recap whose cloud target is set to something other than aws or gcp (for example azure, kept in the
  // browser session from before the settings refused it) cannot be saved, so ask which cloud again instead.
  function cloudCannotBeSaved() {
    var t = f && f.cloud ? f.cloud.target : '';
    return !!t && !knownCloud(t);
  }
  function recapList(keys, advanced) {
    var dl = el('dl');
    keys.forEach(function (k) {
      dl.appendChild(el('dt', '', FLEET_LABELS[k]));
      var dd = el('dd', '', fleetValue(k) + ' ');
      var ch = el('button', 'chip', 'Change');
      ch.type = 'button';
      ch.setAttribute('data-change', k);
      ch.style.padding = '2px 10px';
      ch.style.fontSize = '12px';
      ch.addEventListener('click', function () { if (busy) return; changing = true; openAdvanced = advanced; askFleet(k); });
      dd.appendChild(ch);
      dl.appendChild(dd);
    });
    return dl;
  }
  function fleetRecap() {
    if (cloudCannotBeSaved()) {
      changing = false;
      say('The cloud in these answers is "' + f.cloud.target + '", which can no longer be saved. Pick AWS or Google Cloud (GCP).');
      return askFleet('cloud');
    }
    if (f.new_product.repo_template && f.new_product.repo_visibility === 'internal') return askFleet('templateOrInternal');
    // DRAFT is required: a recap with no drafting table (such as a session kept from before) asks for it first.
    if (!f.draft.drafting_table) {
      changing = true;
      return askFleet('draftingTable');
    }
    if (!f.repo_creation.who) {
      changing = true;
      return askFleet('repoCreators');
    }
    if (!f.thanos.deploys) {
      changing = true;
      return askFleet('thanos');
    }
    step = 'fleet:recap';
    progress('fleet');
    saveAnswers();
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Here is the fleet configuration. Check it, then save. Use Change to pick a different answer.'));
    card.appendChild(recapList(fleetQuestions(), false));
    // The fleet's defaults, collapsed until the admin opens them.
    var adv = el('details', 'advanced');
    adv.open = !!openAdvanced;
    adv.appendChild(el('summary', '', 'Advanced options'));
    adv.appendChild(el('p', '', 'These are the fleet\'s defaults. Change one only if this company needs something else.'));
    adv.appendChild(recapList(advancedQuestions(), true));
    card.appendChild(adv);
    var save = el('button', 'save', 'Save fleet configuration');
    save.type = 'button';
    save.addEventListener('click', saveFleet);
    card.appendChild(save);
    log.appendChild(card);
    clearAnswers();
    scroll();
  }

  async function saveFleet(ev) {
    if (busy) return;
    busy = true;
    var btn = ev && ev.currentTarget;
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    var payload = withoutFleetDefaults(JSON.parse(JSON.stringify(f)));
    delete payload.updated;
    var r = await api('PUT', '/portal-api/fleet-settings', payload);
    busy = false;
    if (r.status === 200) {
      if (btn) { btn.disabled = true; btn.textContent = 'Saved'; }
      ctx.settings = r.body.settings;
      ctx.readiness = r.body.readiness;
      f = null;
      fBase = null;
      openAdvanced = false;
      try { sessionStorage.removeItem(storeKey()); } catch (e) { /* ignore */ }
      await refreshContext();
      paintBrand(ctx.company);
      say('Saved the fleet configuration.');
      (r.body.notices || []).forEach(function (n) { say(n, { cls: 'warn' }); });
      return showReadiness();
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save fleet configuration'; }
    if (r.status === 403) { say('Only a fleet admin can change the fleet configuration.', { cls: 'warn' }); return; }
    var msg = (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || 'Save didn\'t work.';
    say(msg, { cls: 'warn' });
  }

  // What the admin does next, in order: each agent's GitHub App, then the fleet budget, then each agent's model
  // (map demos d8, d9, d10). Each is done in this chat.
  var FLOW_HOOK_LABEL = 'Let the portal wake Flo when work stands still';
  var SIGN_IN_LABEL = 'Set up the GitHub sign-in for product teams';
  var NEXT_STEPS = {
    'github-apps': {
      label: 'Next: create each agent\'s GitHub App',
      go: function () { return showGitHubApps(); },
    },
    budget: {
      label: 'Next: set the fleet budget',
      go: function () { return showFleetBudget(); },
    },
    testproduct: {
      label: 'Next: create the fleet\'s test product',
      go: function () { return showFleetTestProduct(); },
    },
    'finish-testproduct': {
      label: 'Next: finish the fleet\'s test product',
      go: function () { return showFleetTestProduct(); },
    },
    model: {
      label: 'Next: choose each agent\'s model',
      go: function () { return showFleetModels(); },
    },
    config: {
      label: 'Next: finish fleet configuration',
      go: function () { return startFleetConfig(ctx.newProductConfigured ? 'missing' : undefined); },
    },
    cloud: {
      label: 'Next: connect the cloud account for Thanos',
      go: function () { goTo(TEST_PRODUCT_ENV_PAGE); },
    },
    approve: {
      label: 'Next: approve setup for later products',
      go: function () { return showSetupApproval(); },
    },
    install: { label: 'Next: install the fleet', text: '' },
    wake: { label: FLOW_HOOK_LABEL, go: function () { return hasFlowHookAction() ? allowOnce('/portal-api/flow-hook') : openStep('flow-hook'); } },
    'sign-in': { label: SIGN_IN_LABEL, go: function () { return openStep('github-sign-in'); } },
  };
  // What a step of the list opens in this chat.
  function stepKey(s) {
    var path = (s.call && s.call.path) || '';
    if (s.id === 'create-github-apps' || s.id === 'install-github-apps') return 'github-apps';
    if (s.id === 'choose-models') return path === '/portal-api/fleet-budget' ? 'budget' : 'model';
    if (s.id === 'connect-cloud') return path === '/portal-api/fleet-test-product' ? (ctx.fleetTestProduct ? 'finish-testproduct' : 'testproduct') : path === '/portal-api/fleet-settings' ? 'config' : 'cloud';
    return { 'install-fleet': 'install', 'choose-defaults': 'config', 'approve-setup': 'approve', 'github-sign-in': 'sign-in', 'let-portal-wake-flo': 'wake' }[s.id] || '';
  }
  function nextSetupStep() {
    var next = (ctx.steps || []).filter(function (s) { return s.state === 'next'; })[0];
    // The fleet works without these two, and they come last: pendingAgentAction leads to them, after what matters more.
    if (next && next.id !== 'github-sign-in' && next.id !== 'let-portal-wake-flo' && stepKey(next)) {
      NEXT_STEPS.install.text = next.click || '';
      return stepKey(next);
    }
    var by = {};
    (ctx.readiness || []).forEach(function (r) { by[r.id] = r; });
    if (by['github-apps'] && by['github-apps'].state !== 'ready') return 'github-apps';
    var needs = (by.agents && by.agents.needs) || [];
    if (needs.indexOf('budget') >= 0) return 'budget';
    // Thanos and Tessa are checked against the fleet's test product, so it comes before the models step.
    if (!ctx.fleetTestProduct && by.thanos && by.thanos.state !== 'ready') return 'testproduct';
    if (ctx.fleetTestProduct && ctx.fleetTestProduct.ready === false) return 'finish-testproduct';
    if (needs.indexOf('model') >= 0) return 'model';
    return '';
  }
  function hasAgentJobsAction() { return (ctx.readiness || []).some(function (r) { return r.id === 'agent-jobs' && r.canAllow; }); }
  function hasSignInAction() { return (ctx.readiness || []).some(function (r) { return r.id === 'github-sign-in' && r.canAllow; }); }
  var ALLOW_SIGN_IN = 'Allow the GitHub sign-in in the factory';
  function allowSignIn() { return allowOnce('/portal-api/github-sign-in', 'github-sign-in'); }
  function hasFlowHookAction() { return (ctx.readiness || []).some(function (r) { return r.id === 'flow-hook' && r.canAllow; }); }
  function hasTeamsAction() { return (ctx.readiness || []).some(function (r) { return r.id === 'setup-approval' && r.canAllow; }); }
  function teamsMissing() { return hasTeamsAction() && (readinessItem('setup-approval') || {}).state !== 'ready'; }
  var TEAMS_LABEL = 'Give each product its own team';
  function hasCodyAction() { return (ctx.readiness || []).some(function (r) { return r.id === 'cody-workspace' && (r.needs || []).indexOf('repos') >= 0; }); }
  var letCodyWork = async function () {
    clearAnswers();
    var r = await api('POST', '/portal-api/cody-repos', {});
    say((r.body && (r.body.message || (r.body.errors || [])[0])) || 'That did not work just now. Try again in a moment.');
    await refreshContext();
    showReadiness();
  };
  // After Flo set up the fleet's test product: the first pending action, before setting up another product.
  function pendingAgentAction() {
    var key = nextSetupStep();
    if (key && NEXT_STEPS[key].go) return null;
    // The GitHub sign-in is listed first, but comes after the teams step, so it hides no other open step.
    var signIn = readinessItem('github-sign-in');
    var signInStep = signIn && !isDone(signIn) && signIn.state !== 'not-checked'
      ? { label: SIGN_IN_LABEL, cls: 'primary', go: function () { return openStep('github-sign-in'); } } : null;
    for (var i = 0; i < (ctx.readiness || []).length; i++) {
      var id = ctx.readiness[i].id;
      if (id === 'agent-jobs' && hasAgentJobsAction()) return { label: 'Let Tessa and Thanos start their CI jobs', cls: 'primary', go: function () { return allowOnce('/portal-api/agent-jobs'); } };
      if (id === 'flow-hook' && hasFlowHookAction()) return { label: FLOW_HOOK_LABEL, cls: 'primary', go: function () { return allowOnce('/portal-api/flow-hook'); } };
      if (id === 'setup-approval' && teamsMissing()) return { label: TEAMS_LABEL, cls: 'primary', go: showSetupApproval };
      if (id === 'cody-workspace' && hasCodyAction()) return signInStep || { label: "Let Cody work in the products' repos", cls: 'primary', go: letCodyWork };
    }
    return signInStep;
  }
  function readinessChips() {
    var list = [];
    var nextKey = nextSetupStep();
    if (nextKey) {
      var n = NEXT_STEPS[nextKey];
      var apps = readinessItem('github-apps');
      var label = nextKey === 'github-apps' && apps && apps.permissions && apps.permissions.length ? 'Next: fix the GitHub App permissions' : n.label;
      list.push({ label: label, cls: 'primary', go: n.go || function () { say(n.text); readinessChips(); markAsk(); } });
    }
    var jobs = hasAgentJobsAction();
    if (jobs) list.push({ label: 'Let Tessa and Thanos start their CI jobs', go: function () { return allowOnce('/portal-api/agent-jobs'); } });
    if (hasTeamsAction()) list.push({ label: teamsMissing() ? TEAMS_LABEL : 'See how products get their team', go: showSetupApproval });
    var signIn = readinessItem('github-sign-in');
    if (signIn && !isDone(signIn)) list.push({ label: SIGN_IN_LABEL, go: function () { return openStep('github-sign-in'); } });
    if (hasFlowHookAction()) list.push({ label: FLOW_HOOK_LABEL, go: function () { return allowOnce('/portal-api/flow-hook'); } });
    if (!ctx.fleetTestProduct && nextKey !== 'testproduct') list.push({ label: 'Create the fleet\'s test product', go: function () { return showFleetTestProduct(); } });
    if (ctx.fleetTestProduct && nextKey !== 'finish-testproduct') list.push({ label: 'See the fleet\'s test product', go: function () { return showFleetTestProduct(); } });
    if (hasCodyAction()) list.push({ label: "Let Cody work in the products' repos", go: letCodyWork });
    list.push({ label: 'Set up a product', cls: nextKey ? '' : 'primary', go: startProduct });
    list.push({ label: 'Change fleet configuration', go: startFleetConfig });
    // Thanos's environment is set up per product, so it is offered only once a product exists.
    // It is a question about one product, so it is asked on product onboarding.
    if (ctx.productCount > 0) list.push({ label: "Set up Thanos's environment for a product", go: function () { goTo(THANOS_PAGE); } });
    list.push({ label: 'Check again', go: async function () { await refreshContext(); showReadiness(); } });
    chips(list);
  }
  // The one button that leads on from a step that is finished or has nothing of its own to do.
  function onwardChip() {
    var key = nextSetupStep();
    if (key && NEXT_STEPS[key].go) return { label: NEXT_STEPS[key].label, cls: 'primary', go: NEXT_STEPS[key].go };
    return { label: 'Next: set up a product', cls: 'primary', go: startProduct };
  }
  function stepChips(list) {
    if (!list.some(function (c) { return c.cls === 'primary'; })) {
      var on = onwardChip();
      if (!list.some(function (c) { return c.label === on.label; })) list.unshift(on);
      else list.filter(function (c) { return c.label === on.label; })[0].cls = 'primary';
    }
    chips(list);
    markAsk();
  }

  // What the readiness list shows as missing, set up with the admin's own rights: the CI jobs of every product
  // (docs/agent-ci-jobs.md), or the portal's own wake of Flo (docs/flow-handoff.md, "Lost wakes").
  async function allowOnce(path, then) {
    if (busy) return;
    busy = true;
    var r = await api('POST', path, {});
    busy = false;
    say((r.body && r.body.message) || 'That didn\'t work. Try again in a moment.', r.status === 200 ? {} : { cls: 'warn' });
    if (then) return openStep(then);
    await refreshContext();
    showReadiness();
    markAsk();
  }

  // One approval for all products (docs/factory-teams.md): each gets its own team on the factory, now and later.
  async function sendApproval(method, path, body) {
    if (busy) return;
    busy = true;
    var r = await api(method, '/portal-api/setup-approval' + path, body || {});
    busy = false;
    say((r.body && r.body.message) || 'That didn\'t work. Try again in a moment.', r.status === 200 ? {} : { cls: 'warn' });
    await refreshContext();
    await showSetupApproval();
  }
  // Teams for many products take longer than one request: it shows how far it is until it has ended.
  function followTeams(going) {
    var line = say('');
    var tell = function (g) { line.textContent = 'Giving each product its team: ' + g.done + ' of ' + g.total + ' done. It goes on when you leave this page.'; };
    tell(going);
    chips([backToReadiness()]);
    markAsk();
    var run = ++following;
    var look = async function () {
      if (run !== following || step !== 'readiness') return;
      var r = await api('GET', '/portal-api/setup-approval', undefined, true);
      if (run !== following || step !== 'readiness') return;
      if (r.status === 200 && r.body && !r.body.going) return showSetupApproval();
      if (r.status === 200 && r.body) tell(r.body.going);
      window.setTimeout(look, 3000);
    };
    window.setTimeout(look, 3000);
  }
  async function showSetupApproval() {
    step = 'readiness';
    var r = await api('GET', '/portal-api/setup-approval', undefined, true);
    var v = r.body;
    if (r.status !== 200 || !v || v.state === 'too-old' || v.state === 'not-an-addon' || v.state === 'unread') {
      say((v && v.message) || 'I couldn\'t read this from the factory just now. Try again in a moment.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var approved = v.state === 'approved';
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Each product gets its own team on the factory. Its jobs do not wait for other products, and what an agent learns for one product is not known to another. A fleet admin approves this once; after that a new product needs no admin for it.'));
    var ul = el('ul', 'status');
    v.agents.forEach(function (a) {
      var li = el('li');
      li.appendChild(el('strong', '', a.agent));
      li.appendChild(el('small', '', 'works for each product\'s team' + (a.jobs.length ? ' and starts ' + a.jobs.join(', ') + ' in the product\'s repos' : '') + (a.repos && (v.cody || !approved) ? ' and in the product\'s repos' : '')));
      ul.appendChild(li);
    });
    card.appendChild(ul);
    log.appendChild(card);
    if (v.approvedBy) say('Approved by ' + v.approvedBy + (v.approvedAt ? ' on ' + v.approvedAt.slice(0, 10) : '') + '. Normal is up to ' + v.perDay + ' new products in 24 hours; ' + (v.addedToday || 0) + ' were added in the last 24 hours.');
    if (v.message) say(v.message);
    if (v.going) return followTeams(v.going);
    if (v.pausedSince) say('New products are paused since ' + v.pausedSince.slice(0, 16).replace('T', ' ') + ' UTC, because more were added than that. Products that are there go on. Look at what was added before you switch it on again.', { cls: 'warn' });
    if (v.missing.length) say((v.later ? 'Not finished yet, and there is nothing to press now: ' : 'Not finished: ') + v.missing.slice(0, 5).join('; ') + (v.missing.length > 5 ? '; and ' + (v.missing.length - 5) + ' more' : '') + '.', { cls: v.later ? '' : 'warn' });
    var list = [];
    if (v.pausedSince) list.push({ label: 'Switch new products on again', cls: 'primary', go: function () { return sendApproval('POST', '/resume'); } });
    if (!approved || (v.missing.length && !v.later) || !v.cody) list.push({ label: 'Approve', cls: v.pausedSince ? '' : 'primary', go: function () { return sendApproval('PUT', '', { perDay: v.perDay }); } });
    if (v.approvedBy) list.push({ label: 'Withdraw the approval', go: function () {
      say('Products that have their team keep it, and their work goes on. A new product then waits until a fleet admin approves again, and so does another repo or another person for one that is there. Withdraw?');
      chips([{ label: 'Withdraw', go: function () { return sendApproval('DELETE', ''); } }, { label: 'Keep it', cls: 'primary', go: showSetupApproval }]);
      markAsk();
    } });
    list.push(backToReadiness());
    if (!approved) say('How many new products in 24 hours are normal? When more are added, new ones pause until an admin looks. ' + v.perDay + ' is set when you press Approve; type another number to approve with that.');
    chips(list);
    nameField({
      label: 'New products in 24 hours', max: 3, placeholder: String(v.perDay), button: approved ? 'Change' : 'Approve with this',
      check: function (n) { return /^[1-9][0-9]{0,2}$/.test(n) && Number(n) <= 500 ? '' : 'Enter a whole number from 1 to 500.'; },
      go: function (n) { return sendApproval('PUT', '', { perDay: Number(n) }); },
    });
    markAsk();
  }

  // Guided setup creates each fleet agent's GitHub App (map demo d8; docs/guided-setup.md, "Guided setup creates each
  // fleet agent's GitHub App"). Creating or installing an app leaves the portal for GitHub, so it is a form post to the
  // portal, which asks the factory for the agent's manifest and sends it on to GitHub. No key is ever shown here.
  var GITHUB_APP_START = '/ui/setup/github-app/start';
  var APP_STATE_TEXT = {
    'no-app': 'No app yet', 'not-installed': 'Not installed', installed: 'Installed',
    'missing-permissions': 'Missing permissions', unknown: 'Not checked yet',
  };
  function postTo(path, fields) {
    var form = el('form');
    form.setAttribute('method', 'post');
    form.setAttribute('action', path);
    Object.keys(fields).forEach(function (k) {
      var input = el('input');
      input.type = 'hidden';
      input.setAttribute('name', k);
      input.value = fields[k];
      form.appendChild(input);
    });
    document.body.appendChild(form);
    form.submit();
  }
  // Only GitHub's own install page for an app, on the GitHub the portal names; anything else goes through the portal.
  function isInstallPage(url, origin) {
    var o = origin || 'https://github.com';
    if (typeof url !== 'string' || url.indexOf(o + '/apps/') !== 0) return false;
    return /^\/apps\/[A-Za-z0-9][A-Za-z0-9-]{0,99}\/installations\/new$/.test(url.slice(o.length));
  }
  // Only GitHub's own settings pages for apps and installations, on the GitHub the portal names.
  var SETTINGS_PAGE = /^\/(?:organizations\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/)?settings\/(?:apps(?:\/[A-Za-z0-9][A-Za-z0-9-]{0,99}\/permissions)?|installations(?:\/[0-9]+)?)$/;
  function permissionLinks(h, origin) {
    var o = origin || (ctx && ctx.githubOrigin) || 'https://github.com';
    return ((h && h.links) || []).filter(function (l) {
      return l && typeof l.url === 'string' && l.url.indexOf(o + '/') === 0 && SETTINGS_PAGE.test(l.url.slice(o.length));
    }).map(function (l) { return { label: l.label, url: l.url, away: true }; });
  }
  function sayPermission(h, origin) {
    if (!h || !h.text) return;
    say(h.text, { cls: 'warn', links: permissionLinks(h, origin) });
  }
  async function showGitHubApps() {
    step = 'readiness';
    var r = await api('GET', '/portal-api/github-apps', undefined, true);
    if (r.status !== 200 || !r.body) {
      say(r.status === 403 ? 'Only a fleet admin can create the fleet agents\' GitHub Apps.' : 'I couldn\'t read the fleet agents\' GitHub Apps just now. Try again in a moment.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var rows = r.body.agents || [];
    var org = r.body.org || '';
    if (!rows.length) {
      say(r.body.message || 'I couldn\'t read the fleet agents\' GitHub Apps just now. Try again in a moment.');
      if (!org && ctx.settings) { stepChips([{ label: 'Save the GitHub organization', cls: 'primary', go: function () { return startFleetConfig(); } }, backToReadiness()]); return; }
      readinessChips();
      return markAsk();
    }
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Each fleet agent gets its own GitHub App on ' + org + ', with only the permissions that agent needs. You approve each app on GitHub, and its key goes straight to the factory\'s Keymaster, so nobody sees or pastes it.'));
    var ul = el('ul', 'status');
    rows.forEach(function (row) {
      var li = el('li');
      li.setAttribute('data-app', row.role);
      li.appendChild(el('span', 'st' + (row.state === 'installed' ? ' ok' : ''), APP_STATE_TEXT[row.state] || row.state));
      li.appendChild(el('strong', '', row.name));
      li.appendChild(el('small', '', row.detail));
      ul.appendChild(li);
    });
    card.appendChild(ul);
    log.appendChild(card);
    var canCreate = r.body.canCreate !== false;
    if (r.body.message) say(r.body.message, { cls: 'warn' });
    var list = [];
    rows.forEach(function (row) {
      if (!canCreate) return;
      if (row.state === 'no-app') {
        list.push({ label: 'Create GitHub App for ' + row.name, value: row.role, go: function () { postTo(GITHUB_APP_START, { agent: row.role }); } });
      } else if (row.state === 'not-installed') {
        // With the install page the factory named, go straight there; otherwise the portal finds it from the factory.
        list.push({ label: 'Install ' + row.name + '\'s app on GitHub', value: row.role, go: function () {
          if (isInstallPage(row.installUrl, r.body.githubOrigin)) goTo(row.installUrl); else postTo(GITHUB_APP_START, { agent: row.role });
        } });
      }
    });
    if (list.length) list[0].cls = 'primary';
    if (!list.length && rows.every(function (x) { return x.state === 'installed'; })) {
      say('All six fleet agents\' GitHub Apps are installed on ' + org + ' with their minimum permissions.');
    } else if (list.length) {
      say('Pick an agent to create or install its app. On GitHub, approve the app. Choose "Only select repositories" and pick the repos the fleet works on, never "All repositories".');
    }
    rows.forEach(function (row) { sayPermission(row.permission, r.body.githubOrigin); });
    var finished = rows.every(function (x) { return x.state === 'installed'; });
    var shown = readinessItem('github-apps');
    if (shown && isDone(shown) !== finished) await refreshContext();
    var again = { label: 'Check again', go: function () { return showGitHubApps(); } };
    if (finished) {
      list.push(nextSetupStep() !== 'github-apps' ? onwardChip() : { label: 'Next: fleet readiness', cls: 'primary', go: async function () { await refreshContext(); showReadiness(); } });
      list.push(again);
    } else {
      if (!list.length) {
        say(rows.some(function (x) { return x.permission && x.permission.kind === 'add'; }) ? 'Change the permission on GitHub with the links above, accept it, then check again.' : 'Check again in a moment. If this stays, a factory admin looks at the agents named above.');
        again.cls = 'primary';
      }
      list.push(again);
    }
    list.push(backToReadiness());
    chips(list);
    markAsk();
  }

  // Guided setup sets the fleet budget (map demo d9; docs/guided-setup.md, "Guided setup sets the fleet budget"). The
  // admin picks one monthly amount; the portal splits it by each agent's expected use on the factory and starts the
  // deploy of each agent that waited for its budget.
  function usd(n) { return '$' + (Number.isInteger(n) ? String(n) : n.toFixed(2)); }
  function modelPrice(c) {
    return typeof c.inputPerMTok === 'number' && typeof c.outputPerMTok === 'number' ? usd(c.inputPerMTok) + ' in, ' + usd(c.outputPerMTok) + ' out for a million tokens' : 'price not known';
  }
  // Each fleet agent's model, from the factory's own list (GET and POST /portal-api/fleet-models).
  async function showFleetModels() {
    step = 'readiness';
    var r = await api('GET', '/portal-api/fleet-models', undefined, true);
    var b = r.body;
    if (r.status !== 200 || !b || !(b.agents || []).length) {
      say((b && b.message) || 'I couldn\'t read the agents\' models just now. Try again in a moment.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Each agent works with one model. A better one costs more. You can change this later.'));
    var ul = el('ul', 'status');
    b.agents.forEach(function (a) {
      var li = el('li');
      li.appendChild(el('strong', '', a.name));
      li.appendChild(el('small', '', a.problem || a.model || 'No model yet'));
      ul.appendChild(li);
    });
    card.appendChild(ul);
    log.appendChild(card);
    if (b.message) say(b.message, { cls: 'warn' });
    if (!b.choices.length) { readinessChips(); return markAsk(); }
    say('For which agent do you want to choose?');
    chips([{ label: 'All six the same', cls: 'primary', go: function () { return pickModel('all', 'all six agents', b.choices); } }].concat(
      b.agents.map(function (a) { return { label: a.name, go: function () { return pickModel(a.role, a.name, b.choices); } }; }), [backToReadiness()]));
    return markAsk();
  }
  function pickModel(role, name, choices) {
    say('Which model for ' + name + '?');
    chips(choices.map(function (c) {
      return { label: c.name + ' (' + modelPrice(c) + ')', go: async function () {
        var models = {}; models[role] = c.name;
        clearAnswers();
        var r = await api('POST', '/portal-api/fleet-models', { models: models });
        say((r.body && (r.body.message || (r.body.errors || [])[0])) || 'That did not work just now. Try again in a moment.', { cls: r.status === 200 ? '' : 'warn' });
        return showFleetModels();
      } };
    }).concat([backToReadiness()]));
    return markAsk();
  }
  async function showFleetBudget() {
    step = 'readiness';
    var r = await api('GET', '/portal-api/fleet-budget', undefined, true);
    if (r.status !== 200 || !r.body) {
      say(r.status === 403 ? 'Only a fleet admin can set the fleet budget.' : 'I couldn\'t read the fleet budget just now. Try again in a moment.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var b = r.body;
    if (!b.agents || !b.agents.length) {
      say(b.message || 'I couldn\'t read the fleet agents just now. Try again in a moment.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'The fleet budget is what the six fleet agents may spend on AI models each month. Chuck Finley holds each agent to its share. Nothing is spent until an agent works.'));
    var ul = el('ul', 'status');
    b.agents.forEach(function (a) {
      var li = el('li');
      li.setAttribute('data-budget', a.role);
      var has = typeof a.perMonthUsd === 'number';
      li.appendChild(el('span', 'st' + (has ? ' ok' : ''), has ? usd(a.perMonthUsd) + ' a month' : 'No budget yet'));
      li.appendChild(el('strong', '', a.name));
      li.appendChild(el('small', '', a.state === 'PENDING_BUDGET' ? 'Waiting for its budget' : a.state === 'PENDING_DEPLOY' ? 'Waiting to be deployed' : 'Running'));
      ul.appendChild(li);
    });
    card.appendChild(ul);
    log.appendChild(card);
    if (typeof b.factoryMonthUsd === 'number') say('This factory allows ' + usd(b.factoryMonthUsd) + ' a month in all, so the fleet budget can be at most that.');
    if (!b.choices || !b.choices.length) {
      say(b.message || 'This factory\'s monthly budget is $0, so there is no amount to give the fleet. A factory admin raises it first.', { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    say(typeof b.fleetMonthUsd === 'number' ? 'The fleet budget is ' + usd(b.fleetMonthUsd) + ' a month now. Pick a new monthly amount, or go back.' : 'Pick the fleet\'s monthly budget. I split it by how much each agent is expected to use.');
    var list = b.choices.map(function (amount) {
      return { label: usd(amount) + ' a month', value: String(amount), go: function () { confirmFleetBudget(amount, b); } };
    });
    if (typeof b.fleetMonthUsd === 'number' && nextSetupStep() !== 'budget') list.unshift(onwardChip());
    list.push(backToReadiness());
    chips(list);
    markAsk();
  }
  function confirmFleetBudget(amount, b) {
    var split = (b.splits || {})[String(amount)] || {};
    var shares = b.agents.map(function (a) { return a.name + ' ' + usd(split[a.role] || 0); }).join(', ');
    say('Set the fleet budget to ' + usd(amount) + ' a month? Each month: ' + shares + '. Each agent waiting for its budget is then deployed.');
    chips([
      { label: 'Set ' + usd(amount) + ' a month', cls: 'primary', go: function () { setFleetBudget(amount); } },
      { label: 'Pick another amount', go: function () { return showFleetBudget(); } },
    ]);
    markAsk();
  }
  async function setFleetBudget(amount) {
    if (busy) return;
    busy = true;
    var r = await api('POST', '/portal-api/fleet-budget', { monthlyUsd: amount });
    busy = false;
    var msg = (r.body && r.body.message) || (r.status === 403 ? 'Only a fleet admin can set the fleet budget.' : 'Setting the budget didn\'t work. Try again in a moment.');
    say(msg, r.status === 200 ? {} : { cls: 'warn' });
    await refreshContext();
    chips([
      { label: r.status === 200 ? 'Next: fleet readiness' : 'Check again', cls: 'primary', go: async function () { await refreshContext(); showReadiness(); } },
      { label: 'See the fleet budget', go: function () { return showFleetBudget(); } },
    ]);
    markAsk();
  }

  // The fleet's test product (docs/guided-setup.md, "The fleet's test product"). The fleet admin makes it from the saved
  // new-product guidelines, by the same path as any brand-new product, so Thanos and Tessa are checked against it.
  var TEST_PRODUCT_ID = 'fleet-test-product', TEST_PRODUCT_NAME = 'Fleet test product';
  var TEST_PRODUCT_ENV_PAGE = THANOS_PAGE + '&product=' + TEST_PRODUCT_ID;
  function backToReadiness() { return { label: 'Back to fleet readiness', go: async function () { await refreshContext(); showReadiness(); } }; }
  // The portal starts nothing twice: after an unconfirmed start it looks for that run first (docs/flow-handoff.md, section 6).
  function mayStartFlowAgain(run) { return Boolean(run) && ['failed', 'unknown', 'lost'].indexOf(run.state) >= 0; }
  // Whether an agent could merge its own work. The portal puts its warning in the run's progress.
  function sayProtection(run) {
    var report = (run.onboarding && run.onboarding.report) || {};
    if (/Warning:/.test(run.progress || '')) say(run.progress.slice(run.progress.indexOf('Warning:')), { cls: 'warn' });
    else if (report.branchProtected === true) say('The default branch is protected.');
    else if (report.branchProtected === false) say('The default branch is not protected. A person who owns the repo protects it.', { cls: 'warn' });
  }
  function isGoing(run) { return Boolean(run) && ['queued', 'running', 'stuck'].indexOf(run.state) >= 0; }
  // Follows a run until it ends or the person moves on. `read` answers the portal's view; `ended` shows the outcome.
  function followRun(run, read, ended, name) {
    var mine = ++following;
    var line = say(run.progress || 'Flo is working on ' + name + '.');
    var tries = 0;
    var timer = typeof window !== 'undefined' && window.setTimeout ? window.setTimeout.bind(window) : null;
    if (!timer) return;
    var note = say('This screen updates by itself. You can wait here.');
    var next = function () { timer(tick, tries < 60 ? 3000 : 10000); };
    var tick = async function () {
      if (mine !== following) return;
      tries += 1;
      var r;
      try { r = await read(); } catch (e) { r = { status: 0 }; }
      if (mine !== following) return;
      if (r.status === 401) return;
      var now = r.status === 200 && r.body ? r.body.flowRun : null;
      if (now && !isGoing(now)) {
        note.remove();
        line.remove();
        clearAsk();
        try { await ended(r.body); } catch (e) { say('Something went wrong on my side. Check again.', { cls: 'warn' }); }
        return;
      }
      if (now && now.progress && line.textContent !== now.progress) { line.textContent = ''; fillMessage(line, now.progress); }
      if (tries >= 150) { note.textContent = 'Flo is taking longer than usual. Check again in a few minutes.'; return; }
      next();
    };
    next();
  }
  // Why a run failed. One recorded before the portal named a missing answer is named here.
  function failureOf(run) {
    var o = run.onboarding || {};
    if (run.state === 'failed' && run.runId && o.planned && o.report && !Object.keys(o.report).length) {
      return 'Flo\'s run ' + run.runId + ' ended without an answer, so the portal cannot tell whether she created ' + o.planned.repo + ', its board or sdlc.yaml. Nothing was recorded. Start Flo again; each step is safe to repeat. If it happens again, give this run id to a factory admin.';
    }
    return run.failure;
  }
  function runHelp(run) { return run && run.onboarding && run.onboarding.permission; }
  function sayFlowRun(run) {
    if (!run || !run.state) return;
    if (run.state === 'succeeded') {
      var report = (run.onboarding && run.onboarding.report) || {};
      say(report.repo ? 'Done. Flo set up the fleet\'s test product: repo ' + report.repo + (report.board ? ', board ' + report.board : '') + (report.sdlcCommit ? ', and sdlc.yaml' : '') + '.'
        : run.result || 'Flo finished setting up the fleet\'s test product.');
      sayProtection(run);
    } else if (mayStartFlowAgain(run)) say(failureOf(run) || run.progress || 'Flo could not finish setting up the fleet\'s test product.', { cls: 'warn' });
    else say(run.progress || 'Flo is still setting up the fleet\'s test product.');
  }
  function testProductEnvChip(r) {
    var env = r && r.environment;
    if (env && env.recorded) return null;
    return { label: 'Answer Thanos\'s questions for the fleet\'s test product', cls: 'primary', go: function () { goTo(TEST_PRODUCT_ENV_PAGE); } };
  }
  // What Flo's GitHub App needs now. A portal on a factory says it as it stands; otherwise the run's own note.
  function setupHelp(b) {
    var run = b.flowRun || {};
    var noted = run.onboarding && run.onboarding.permission;
    if ('setupPermission' in b) {
      if (b.setupPermission) return b.setupPermission;
      // The factory did not say how it stands now: keep what the run saved, with its links.
      if (b.mayCreateRepos === undefined) return noted || null;
      return noted && noted.kind === 'accept' ? noted : null;
    }
    return noted || null;
  }
  function showTestProductState(b) {
    var run = b.flowRun || {};
    var again = { label: 'Check again', go: function () { return showFleetTestProduct(); } };
    var envChip = testProductEnvChip(b);
    if (isGoing(run)) {
      var envNote = null;
      if (envChip) envNote = say('Thanos still needs the test product\'s cloud account and credential reference. Those are not in the guidelines, so you answer them.' + (b.prefill ? ' Cloud, region and environment come from the saved guidelines.' : ''));
      var wait = [];
      if (envChip) wait.push(envChip);
      again.cls = envChip ? '' : 'primary';
      wait.push(again, backToReadiness());
      chips(wait);
      followRun(run, function () { return api('GET', '/portal-api/fleet-test-product'); }, async function (now) {
        var ended = (now && now.flowRun && now.flowRun.state) || '';
        if (envNote && !isGoing({ state: ended })) envNote.remove();
        await refreshContext();
        showTestProductState(now);
      }, 'the fleet\'s test product');
      return markAsk();
    }
    var help = setupHelp(b);
    var shownRun = run.onboarding ? Object.assign({}, run, { onboarding: Object.assign({}, run.onboarding, { permission: help }) }) : run;
    sayFlowRun(shownRun);
    var list = [];
    if (b.repoQuestion) list.push({ label: 'Decide about the repo', cls: 'primary', go: function () { goTo(PRODUCT_PAGE + '?repo=' + TEST_PRODUCT_ID); } });
    if (mayStartFlowAgain(run)) {
      if (help) {
        sayPermission(help, b.githubOrigin);
        if (help.kind === 'add') {
          say('Once you have added the permission and accepted it on GitHub, check again.');
          again.cls = 'primary';
          list.push(again);
          var retry = startFlowAgainChip();
          retry.cls = '';
          list.push(retry);
        } else list.push(startFlowAgainChip(), again);
      } else {
        if (run.onboarding && run.onboarding.report && run.onboarding.report.stopped === 'app_cannot_create_repos' && b.mayCreateRepos === true) {
          say('Flo\'s GitHub App has Administration now. If you accepted the change on GitHub, start Flo again.');
        }
        list.push(startFlowAgainChip(), again);
      }
      if (envChip) { envChip.cls = ''; list.push(envChip); }
    } else {
      if (envChip) {
        say('Thanos still needs the test product\'s cloud account and credential reference. Those are not in the guidelines, so you answer them.' + (b.prefill ? ' Cloud, region and environment come from the saved guidelines.' : ''));
        list.push(envChip);
      }
      list.push(again);
    }
    list.push(backToReadiness());
    if (run.state === 'succeeded' && !list.some(function (x) { return x.cls === 'primary'; })) {
      var pending = pendingAgentAction();
      if (pending) list.unshift(pending);
    }
    stepChips(list);
  }
  async function showFleetTestProduct() {
    step = 'readiness';
    progress('readiness');
    clearAnswers();
    var r = await api('GET', '/portal-api/fleet-test-product');
    if (r.status !== 200 || !r.body) {
      say(r.status === 403 ? 'Only a fleet admin can create the fleet\'s test product.' : (r.body && r.body.errors ? r.body.errors.join(' ') : 'I couldn\'t read the fleet\'s test product just now. Try again in a moment.'), { cls: 'warn' });
      readinessChips();
      return markAsk();
    }
    var b = r.body;
    if (b.product) {
      say('The fleet\'s test product is ' + b.product.productId + (b.product.repos && b.product.repos.length ? ', with the repo ' + b.product.repos[0] : '') + '. Thanos and Tessa are checked against it. Product teams don\'t see it in their lists.');
      if (b.environment && b.environment.recorded && b.environment.environment) {
        var c = b.environment.environment;
        say('Thanos environment for the fleet\'s test product: ' + (CLOUD_NAMES[c.cloud] || c.cloud) + ' ' + c.account + ' / ' + c.region + ' / environment ' + c.environment + ', credential reference ' + c.credentialRef + '.');
      }
      return showTestProductState(b);
    }
    var plan = (await api('GET', '/portal-api/new-product/plan?name=' + encodeURIComponent(TEST_PRODUCT_NAME) + '&scope_id=' + TEST_PRODUCT_ID)).body || b.plan || {};
    if (!plan.configured) {
      say((plan.message || 'The new-product guidelines are not complete yet.') + ' The fleet\'s test product is made from them, so finish them first.', { cls: 'warn' });
      chips([{ label: 'Change fleet configuration', cls: 'primary', go: startFleetConfig }, backToReadiness()]);
      return markAsk();
    }
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'The fleet\'s test product is a brand-new product made from your saved new-product guidelines, with exactly the rules a product team\'s brand-new product gets. Thanos\'s environment and Tessa\'s tests are checked against it, so fleet setup can finish before any product team signs up. You are its product owner and tech lead. Product teams don\'t see it in their lists.'));
    var dl = el('dl');
    [['Product', TEST_PRODUCT_NAME + ' (' + TEST_PRODUCT_ID + ')'], ['Repo', plan.repo + (plan.visibility ? ' (' + plan.visibility + ')' : '')], ['Board', plan.title],
      ['Cloud', plan.cloud ? (CLOUD_NAMES[plan.cloud.target] || plan.cloud.target) + ' / ' + plan.cloud.region + ' / ' + plan.cloud.environment : '(not set)']].forEach(function (row) {
      dl.appendChild(el('dt', '', row[0]));
      dl.appendChild(el('dd', '', row[1]));
    });
    card.appendChild(dl);
    log.appendChild(card);
    if (b.setupPermission && b.setupPermission.kind === 'add') {
      say('Flo can\'t create ' + plan.repo + ' yet.');
      sayPermission(b.setupPermission, b.githubOrigin);
      say('Once you have added the permission and accepted it on GitHub, check again.');
      chips([{ label: 'Check again', cls: 'primary', go: function () { return showFleetTestProduct(); } }, backToReadiness()]);
      return markAsk();
    }
    say('Create it? Flo then creates the repo ' + plan.repo + ', the board ' + plan.title + ' and the first commit of sdlc.yaml, as for any brand-new product.');
    chips([
      { label: 'Create the fleet\'s test product', cls: 'primary', go: function () { return createFleetTestProduct(); } },
      backToReadiness(),
    ]);
    markAsk();
  }
  // A failed, unconfirmed or lost Flo run is started again by the same POST, with the same defaults.
  function startFlowAgainChip() {
    return { label: 'Start Flo again', cls: 'primary', go: function () { return createFleetTestProduct(); } };
  }
  async function createFleetTestProduct() {
    if (busy) return;
    busy = true;
    clearAnswers();
    var r = await api('POST', '/portal-api/fleet-test-product', {});
    busy = false;
    if (r.status === 201 || r.status === 200) {
      var p = (r.body && r.body.product) || {};
      var run = (r.body && r.body.flowRun) || {};
      if (r.status === 201) say('Created the fleet\'s test product ' + (p.productId || TEST_PRODUCT_ID) + '.' + (isGoing(run) ? ' Flo is creating its repo, board and sdlc.yaml.' : ''));
      else if (isGoing(run)) say('Flo is on it. I\'ll show how it goes here.');
      await refreshContext();
      return showTestProductState(r.body || {});
    }
    var msg = (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || (r.status === 403 ? 'Only a fleet admin can create the fleet\'s test product.' : 'Creating the fleet\'s test product didn\'t work. Try again in a moment.');
    say(msg, { cls: 'warn' });
    chips([{ label: 'Try again', cls: 'primary', go: function () { return showFleetTestProduct(); } }, backToReadiness()]);
    markAsk();
  }

  // A step of the checklist: its state, why it is not done, and what to do (docs/guided-setup.md, "Every setup screen shows the next step").
  var STEP_HELP = {
    'fleet-config': 'Finish the fleet configuration.',
    draft: 'Choose the DRAFT drafting table in fleet configuration.',
    agents: 'The fleet agents run on the factory. When no step here fixes it, a factory admin looks at the agents named above.',
    finley: 'Chuck Finley comes with the factory. There is nothing to set up for him here; a factory admin checks that he is available.',
    'github-apps': 'Create, install or fix each agent\'s GitHub App.',
    'github-sign-in': 'A fleet admin does this once. Then a product\'s team creates or connects its repos itself.',
    'github-org': 'Each agent\'s GitHub App has to be installed on the fleet\'s GitHub organization.',
    thanos: 'Thanos is checked against the fleet\'s test product and its environment.',
    tessa: 'Tessa is checked against the fleet\'s test product, once Thanos has deployed its test environment.',
  };
  async function openStep(id) {
    step = 'readiness';
    progress('readiness');
    clearAnswers();
    await refreshContext();
    var r = readinessItem(id);
    if (!r) return showReadiness();
    var done = isDone(r);
    say(r.label + ': ' + (STATE_TEXT[r.state] || r.state) + '.\n' + (r.detail || ''), done ? {} : { cls: 'warn' });
    (r.steps || []).forEach(function (s) {
      say(s.text, { links: (s.links || []).filter(function (l) { return /^https?:\/\//.test(l.url); }).map(function (l) { return { label: l.label, url: l.url, away: true }; }) });
    });
    (r.permissions || []).forEach(function (h) { sayPermission(h); });
    var list = [];
    var needs = r.needs || [];
    var own = function (label, go) { list.push({ label: label, cls: done || list.length ? '' : 'primary', go: go }); };
    if (id === 'fleet-config' || id === 'draft') own(done ? 'Change fleet configuration' : 'Finish fleet configuration', function () {
      var s = ctx.settings || {};
      var gap = !done && ctx.newProductConfigured && (id === 'draft' ? !(s.draft && s.draft.drafting_table) : (!(s.repo_creation && s.repo_creation.who) || !(s.thanos && s.thanos.deploys)));
      return startFleetConfig(gap ? 'missing' : undefined);
    });
    if ((id === 'github-apps' || id === 'github-org') && ctx.settings && ctx.settings.new_product && !ctx.settings.new_product.github_org) own('Save the GitHub organization', function () { return startFleetConfig(); });
    else if (id === 'github-apps' || id === 'github-org') own(done ? 'See the GitHub Apps' : 'Open the GitHub Apps step', function () { return showGitHubApps(); });
    if (id === 'github-sign-in' && hasSignInAction()) own(ALLOW_SIGN_IN, allowSignIn);
    if (id === 'agents') {
      if (needs.indexOf('budget') >= 0) own('Set the fleet budget', function () { return showFleetBudget(); });
      if (needs.indexOf('model') >= 0) own('Choose the agents\' models', function () { return showFleetModels(); });
      if (!list.length && done) own('See the fleet budget', function () { return showFleetBudget(); });
    }
    if (id === 'thanos' || id === 'tessa') {
      var t = ctx.fleetTestProduct;
      if (!t || t.ready === false) own(t ? 'Open the fleet\'s test product' : 'Create the fleet\'s test product', function () { return showFleetTestProduct(); });
      else if (id === 'thanos') own(done ? 'Change Thanos\'s environment for the test product' : 'Answer Thanos\'s questions for the fleet\'s test product', function () { goTo(TEST_PRODUCT_ENV_PAGE); });
      else own('See the fleet\'s test product', function () { return showFleetTestProduct(); });
    }
    var lead = list.some(function (c) { return c.cls === 'primary'; });
    say(done ? 'This step is done. Nothing more is needed here.' : (STEP_HELP[id] || 'There is nothing to do for this here.') + (lead ? '' : ' Go on with the next step of setup.'));
    list.push({ label: 'Check again', go: function () { return openStep(id); } });
    list.push(backToReadiness());
    stepChips(list);
  }

  function showReadiness() {
    step = 'readiness';
    progress('readiness');
    saveAnswers();
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Here is where fleet setup stands. I only mark something done when the portal can confirm it.'));
    var ul = el('ul', 'status');
    (ctx.readiness || []).forEach(function (r) {
      var li = el('li');
      var st = el('span', 'st' + (r.state === 'done' || r.state === 'answered' || r.state === 'ready' ? ' ok' : ''), STATE_TEXT[r.state] || r.state);
      li.appendChild(st);
      li.appendChild(el('strong', '', r.label));
      // The GA gap an item belongs to is kept in the data, not shown to the admin.
      li.appendChild(el('small', '', r.detail));
      ul.appendChild(li);
    });
    card.appendChild(ul);
    log.appendChild(card);
    paintFleetCard();
    readinessChips();
    scroll();
  }

  async function pickEnvProduct() {
    var r = await api('GET', '/portal-api/products');
    var products = (r.status === 200 && r.body && r.body.products) || [];
    if (!products.length) {
      say('No product is registered yet. Enable a product first; after it is saved I ask where Thanos creates its infrastructure.');
      return startProduct();
    }
    say("Which product should I set up Thanos's environment for?");
    var list = products.map(function (p) {
      return { label: (p.name || p.productId) + ' (' + p.productId + ')', value: p.productId, said: p.name || p.productId, go: function () { return startEnvSetup(p.productId, p.name || p.productId); } };
    });
    list.push({ label: 'Enable a new product instead', go: startProduct });
    chips(list);
    markAsk();
  }

  function startMenu() {
    step = 'start';
    progress('start');
    saveAnswers();
    say('What would you like to do?');
    chips([
      { label: 'Set up or change fleet configuration', go: startFleetConfig },
      { label: 'Check fleet readiness', go: async function () { await refreshContext(); showReadiness(); } },
      { label: 'Set up a product', go: startProduct },
    ]);
    markAsk();
  }

  // Fleet setup is done once every new-product setting and the DRAFT drafting table are saved.
  function readinessDone(id) {
    var r = (ctx.readiness || []).filter(function (x) { return x.id === id; })[0];
    return !!r && r.state === 'done';
  }
  // A drafting table that is chosen but still waits for the DRAFT setup step (not-set-up) does not send the admin
  // back into the chat; the readiness list says what to run.
  function fleetConfigDone() {
    var d = (ctx.readiness || []).filter(function (x) { return x.id === 'draft'; })[0];
    return readinessDone('fleet-config') && !!d && (d.state === 'done' || d.state === 'not-set-up');
  }

  // ---------------------------------------------------------------- product setup

  // On fleet setup, "Set up a product" opens product onboarding, its own screen.
  function startProduct() {
    if (MODE !== 'product') return goTo(PRODUCT_PAGE);
    a = freshProduct();
    changing = false;
    ask('kind');
  }

  var handlers = {};
  function ask(key, s) {
    step = key;
    sub = s || null;
    progress(key);
    clearAnswers();
    saveAnswers();
    handlers[key].ask();
    markAsk();
  }
  function next(after) {
    if (changing) { changing = false; return recap(); }
    var n = STEPS[STEPS.indexOf(after) + 1];
    if (!n) return recap();
    ask(n);
  }

  handlers.kind = {
    ask: function () {
      say('Is this an existing product, with code already in GitHub, or a brand-new one?');
      chips([
        { label: 'Existing product', go: function () { a.kind = 'existing'; a.repos = []; a.plannedRepo = ''; tick('kind', true); next('kind'); } },
        { label: 'Brand-new product', go: function () { a.kind = 'new'; a.repos = []; tick('kind', true); next('kind'); } },
      ]);
      markAsk();
    },
  };

  handlers.name = {
    ask: function () {
      if (sub === 'confirm') {
        say('Its short ID will be "' + a.scope_id + '".' + (a.scopeNote || ''));
        chips([{ label: 'Use "' + a.scope_id + '"', cls: 'primary', go: function () { a.scopeNote = ''; tick('name', true); next('name'); } }]);
        markAsk();
        return;
      }
      say('What is the product called?');
      chips(keepButton(a.name, '', function () { next('name'); }));
      nameField({ label: 'Product name', max: 100, go: async function (v) {
        if (!slugify(v)) { say('I need a name with at least one letter or digit.'); return handlers.name.ask(); }
        a.name = v;
        await proposeId();
      } });
      markAsk();
    },
  };

  async function proposeId() {
    var base = slugify(a.name), id = base, n = 1, r = null;
    busy = true;
    clearAnswers();
    for (;;) {
      r = await api('GET', '/portal-api/scope-available?id=' + encodeURIComponent(id));
      if (r.status !== 200 || (r.body && r.body.available) || n >= 20) break;
      n += 1;
      id = base + '-' + n;
    }
    busy = false;
    a.scope_id = id;
    a.scopeNote = r && r.status !== 200 ? ' (I couldn\'t confirm it\'s free just now; I\'ll check again when you save.)' : '';
    ask('name', 'confirm');
  }

  var PURPOSE_FOR = [
    ['customers', 'Our customers', 'For our customers.'],
    ['staff', 'Our own staff', 'For our own staff.'],
    ['both', 'Our customers and staff', 'For our customers and staff.'],
    ['teams', 'Other teams in the company', 'For other teams in the company.'],
  ];
  var PURPOSE_KIND = [
    ['website', 'A website people use', 'A website people use.'],
    ['webapp', 'A web app with accounts', 'A web app with accounts.'],
    ['store', 'An online store', 'An online store.'],
    ['internal', 'An internal tool', 'An internal tool.'],
    ['api', 'An API or service', 'An API or service.'],
  ];
  function composePurpose() {
    var parts = [];
    var k = PURPOSE_KIND.filter(function (x) { return x[0] === a.purposeKind; })[0];
    var w = PURPOSE_FOR.filter(function (x) { return x[0] === a.purposeFor; })[0];
    if (k) parts.push(k[2]);
    if (w) parts.push(w[2]);
    return parts.join(' ');
  }
  handlers.purpose = {
    ask: function () {
      if (sub === 'kind') {
        say('What kind of product is ' + a.name + '?');
        var kl = PURPOSE_KIND.map(function (x) { return { label: x[1], value: x[0], go: function () { a.purposeKind = x[0]; next('name'); } }; });
        kl.push({ label: 'Skip this', go: function () { a.purposeKind = null; next('name'); } });
        chips(kl);
        markAsk();
        return;
      }
      say('Who is ' + a.name + ' for?');
      var list = PURPOSE_FOR.map(function (x) { return { label: x[1], value: x[0], go: function () { a.purposeFor = x[0]; ask('purpose', 'kind'); } }; });
      list.push({ label: 'Skip this', go: function () { a.purposeFor = null; ask('purpose', 'kind'); } });
      chips(list);
      markAsk();
    },
  };

  handlers.code = {
    ask: function () {
      if (a.kind === 'new' && sub !== 'repos') return askNew();
      if (sub === 'protect' && a.repos.length) return askProtect();
      a.protectBranch = '';
      say('Where does the code live? Pick the GitHub repo.');
      var repos = (ctx.choices && ctx.choices.repos) || [];
      chips(repos.map(function (r) { return { label: r, value: r, go: function () { a.repos = [r]; return checkRepos(); } }; }));
      var parts = function (v) { return v.split(',').map(function (x) { return x.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/, ''); }).filter(function (x, i, all) { return x && all.findIndex(function (y) { return y.toLowerCase() === x.toLowerCase(); }) === i; }); };
      nameField({ label: (repos.length ? 'Another repository' : 'Repository') + ' (owner/name; ' + (ctx.maxRepos ? 'up to ' + ctx.maxRepos : 'several') + ' with a comma between them, the main one first)', repo: true, check: function (v) { return !parts(v).length || !parts(v).every(function (x) { return REPO.test(x); }) ? 'A repo is owner/name, like acme/web-app.' : parts(v).length > ctx.maxRepos ? 'A product can have at most ' + ctx.maxRepos + ' repos.' : ''; },
        go: function (v) { a.repos = parts(v); return checkRepos(); } });
      markAsk();
    },
  };

  // The company's answer to who may create product repos. The server decides again when anything is saved or started.
  function repoRefusal() { return ctx.repoCreation && ctx.repoCreation.allowed === false ? ctx.repoCreation.message : ''; }

  async function askNew() {
    if (repoRefusal()) {
      say(repoRefusal() + '\nIf you already have a repo, we can carry on as an existing product.');
      markAsk();
      return chips([{ label: 'Use an existing repo instead', go: useExisting }]);
    }
    busy = true;
    var r = await api('GET', '/portal-api/new-product/plan?' + new URLSearchParams({ name: a.name, scope_id: a.scope_id, purpose: composePurpose() }));
    busy = false;
    var p = r.body || {};
    if (r.status !== 200) {
      say('I couldn\'t load the new-product plan just now.');
      markAsk();
      return chips([{ label: 'Try again', go: askNew }, { label: 'Use an existing repo instead', go: useExisting }]);
    }
    if (!p.configured) {
      say((p.message || 'Your fleet admin hasn\'t set up the defaults for new products yet, so I can\'t plan a repo for you.') + '\nIf you already have a repo, we can carry on as an existing product.');
      markAsk();
      var list = [];
      if (ctx.isAdmin) list.push({ label: 'Set up fleet configuration now', cls: 'primary', go: function () { goTo(FLEET_PAGE); } });
      list.push({ label: 'Use an existing repo instead', go: useExisting });
      return chips(list);
    }
    say('Here\'s what Flo would create after you save:\n- Repo: ' + p.repo + ' (' + p.visibility + ')' + (p.template ? ', from the template ' + p.template : '') + '\n- Board: ' + p.boardDescription + '\nSave hands this product to Flo. Flo creates the repo and board.');
    markAsk();
    chips([
      { label: 'Use this plan', cls: 'primary', go: function () { a.repos = []; a.plannedRepo = p.repo; tick('code', true); next('code'); } },
      { label: 'Use an existing repo instead', go: useExisting },
    ]);
  }
  function useExisting() { a.kind = 'existing'; ask('code', 'repos'); }

  async function checkRepos() {
    busy = true;
    clearAnswers();
    var names = a.repos.join(', ');
    say('Let me check I can reach ' + names + '...');
    var checks = await Promise.all(a.repos.map(function (repo) { return api('POST', '/portal-api/repo-check', { repo: repo, connect: true }); }));
    busy = false;
    if (checks.some(function (r) { return r.status !== 200; })) {
      say('I couldn\'t run the check on ' + names + ' just now.');
      markAsk();
      return chips([{ label: 'Check again', go: checkRepos }, { label: 'Change the repo', go: function () { ask('code'); } }]);
    }
    var open = checks.map(function (r) { return r.body || {}; }).filter(function (b) { return !b.signIn; });
    if (!open.length) {
      say('After you save, you connect ' + names + ' on GitHub with one sign-in. ' + (a.repos.length > 1 ? 'Their' : 'Its') + ' branch rules stay as they are.');
      return leaveRules();
    }
    open.forEach(function (b) {
      say(b.summary || ('Checked ' + (b.repo || names) + '.'));
      if (b.verdict === 'ok') return;
      (b.apps || []).forEach(function (app) {
        if (app.permission) return sayPermission(app.permission);
        if (app.permissionHelp) return say(app.permissionHelp);
        if (app.state === 'validated' || !app.installUrl) return;
        say(app.identity + ' still needs to be installed on this repo.', { links: [{ label: 'Install ' + app.identity, url: app.installUrl }] });
      });
    });
    if (open.every(function (b) { return b.verdict === 'ok'; })) return askProtect();
    markAsk();
    chips([
      { label: 'Check again', cls: 'primary', go: checkRepos },
      { label: 'Change the repo', go: function () { ask('code'); } },
      { label: 'Continue (Flo checks again at onboarding)', go: function () { return askProtect(); } },
    ]);
  }
  function leaveRules() {
    a.protectBranch = 'no';
    sub = null;
    tick('code', true);
    return next('code');
  }
  // An existing repo is changed only after a clear yes (docs/guided-setup.md, "Branch protection on an existing repo").
  function protectRules(repo) {
    return 'Should Flo protect the default branch of ' + repo + '? If you say yes, these rules apply to everyone, admins included:\n- Changes go in only through a pull request with one approval, and new commits need a new approval.\n- A check named test must pass. If nothing in the repo reports a check with that name, no pull request can merge.\n- No force push, and the branch cannot be deleted.\nIf you say no, Flo changes no rules on this repo.';
  }
  function askProtect() {
    // Flo sets rules on one repo of a product. The page of the product warns about each repo that has none.
    if (repoRefusal() || a.repos.length > 1) {
      say('Flo leaves the branch rules of ' + a.repos.join(', ') + ' as they are. ' + repoRefusal());
      return leaveRules();
    }
    sub = 'protect';
    clearAnswers();
    saveAnswers();
    say(protectRules(a.repos[0]) + '\nAfter you save, I ask you to prove that the repo is yours before Flo changes its rules.');
    markAsk();
    var done = function (v) { return function () { a.protectBranch = v; sub = null; tick('code', true); next('code'); }; };
    chips([{ label: 'Yes, protect it', value: 'yes', go: done('yes') }, { label: 'No, leave it as it is', value: 'no', go: done('no') }]);
  }

  function offeredPeople() {
    var people = (ctx.choices && ctx.choices.people) || [];
    if (ctx.principal && people.indexOf(ctx.principal) < 0) people = [ctx.principal].concat(people);
    return people;
  }
  function peopleSource() {
    return ctx.choices && ctx.choices.peopleAreFactoryIdentities
      ? 'Pick from people who have signed in to the portal.'
      : 'Pick from people who have signed in to the portal or are already on a product team.';
  }
  // A recap kept in this browser session may hold a person guided setup no longer offers (a typed name
  // from an earlier product team). On a portal pointed at a factory, saving it would be refused.
  function staleTechLead() {
    if (!(ctx.choices && ctx.choices.peopleAreFactoryIdentities)) return false;
    return Boolean(a.techLead && offeredPeople().indexOf(a.techLead) < 0);
  }
  function stalePeople() {
    if (!(ctx.choices && ctx.choices.peopleAreFactoryIdentities)) return false;
    var people = offeredPeople();
    return Boolean((a.techLead && people.indexOf(a.techLead) < 0) || (a.pm && people.indexOf(a.pm) < 0));
  }
  function peopleButtons(go, current) {
    return offeredPeople().map(function (p) {
      return { label: p === ctx.principal ? p + ' (you)' : p, value: p, said: p, cls: p === current ? 'keep' : '', go: function () { go(p); } };
    });
  }
  handlers.people = {
    ask: function () {
      // A session kept at the product manager question may hold a tech lead guided setup no longer offers.
      if (sub === 'pm' && staleTechLead()) sub = null;
      if (sub === 'pm') {
        say('Who is the product manager? ' + peopleSource() + ' Someone who is not listed needs to sign in to the portal once, and then appears here.');
        chips(peopleButtons(function (p) { a.pm = p; finishPeople(); }, a.pm));
        markAsk();
        return;
      }
      say('Who is the tech lead? ' + peopleSource() + ' Someone who is not listed needs to sign in to the portal once, and then appears here.');
      chips(peopleButtons(function (p) { a.techLead = p; sub = 'pm'; handlers.people.ask(); saveAnswers(); }, a.techLead));
      markAsk();
    },
  };
  function finishPeople() {
    say('Got it: tech lead ' + a.techLead + ', product manager ' + a.pm + '.');
    tick('people', true);
    next('people');
  }

  function recap() {
    // Never offer Save while the tech lead or product manager is not a person guided setup offers.
    if (stalePeople()) {
      say('The tech lead or product manager kept from this session is not a person guided setup offers now. Please pick again.');
      return ask('people');
    }
    step = 'recap';
    progress('recap');
    clearAnswers();
    saveAnswers();
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Here\'s everything. Check it, then save. Use Change to pick a different answer.'));
    var dl = el('dl');
    [
      ['kind', 'New or existing', a.kind === 'new' ? 'Brand-new product' : 'Existing product'],
      ['name', 'Name and ID', a.name + ' (' + a.scope_id + ')'],
      ['purpose', 'Who it\'s for', composePurpose() || '(skipped)'],
      ['code', 'Code', a.repos.join(', ') || a.plannedRepo || 'Flo will create the repo'],
    ].concat(a.kind === 'existing' ? [['protect', 'Protect the default branch', a.protectBranch === 'yes' ? 'Yes' : a.protectBranch === 'no' ? 'No' : 'No (not answered)']] : [], [
      ['people', 'Tech lead', a.techLead],
      ['people', 'Product manager', a.pm],
    ]).forEach(function (row) {
      dl.appendChild(el('dt', '', row[1]));
      var dd = el('dd', '', row[2] + ' ');
      var ch = el('button', 'chip', 'Change');
      ch.type = 'button';
      ch.setAttribute('data-change', row[0]);
      ch.style.padding = '2px 10px';
      ch.style.fontSize = '12px';
      ch.addEventListener('click', function () {
        if (busy) return;
        changing = true;
        if (row[0] === 'people' && row[1] === 'Product manager') ask('people', 'pm');
        else if (row[0] === 'protect') ask('code', 'protect');
        else ask(row[0]);
      });
      dd.appendChild(ch);
      dl.appendChild(dd);
    });
    card.appendChild(dl);
    // Connecting the product is the yes for this one file (docs/guided-setup.md, "The board of an existing product").
    if (a.kind === 'existing' && a.repos.length) card.appendChild(el('p', '', 'If ' + a.repos[0] + ' has no sdlc.yaml, Flo creates a board for the product and adds that one file to it: she opens a pull request and merges it when the repo\'s own rules let her. An sdlc.yaml that is there stays as it is.'));
    var save = el('button', 'save', 'Save');
    save.type = 'button';
    save.addEventListener('click', doSave);
    card.appendChild(save);
    log.appendChild(card);
    scroll();
  }

  async function doSave(ev) {
    if (busy) return;
    busy = true;
    var btn = ev && ev.currentTarget;
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    var r = await api('POST', '/portal-api/products', {
      productId: a.scope_id,
      name: a.name,
      purpose: composePurpose(),
      kind: a.kind,
      repos: a.repos,
      protectBranch: a.kind === 'existing' && a.protectBranch === 'yes',
      techLead: a.techLead,
      pm: a.pm,
    });
    busy = false;
    if (r.status === 201) {
      try { sessionStorage.removeItem(storeKey()); } catch (e) { /* ignore */ }
      var product = (r.body && r.body.product) || {};
      var run = (r.body && r.body.flowRun) || product.flowRun || {};
      if (btn) { btn.disabled = true; btn.textContent = 'Saved'; }
      progress('saved');
      var prove = r.body && r.body.repoQuestion && r.body.repoQuestion.kind === 'prove';
      if (r.body && r.body.connectUrl) {
        say('Saved! ' + a.name + ' is registered. One thing is left: connect ' + a.repos.join(', ') + ' on GitHub with one sign-in.');
        return githubStep(r.body.connectUrl);
      }
      if (r.body && r.body.githubStepUrl && !prove) {
        say('Saved! ' + a.name + ' is registered. One thing is left: create its repo on GitHub as yourself. Flo then sets up the rest.');
        return githubStep(r.body.githubStepUrl);
      }
      var notStarted = run.state === 'failed' && !run.runId;
      say('Saved! ' + a.name + ' is registered.' + (prove ? ' One thing is left: its repo.' : notStarted ? '' : ' Flo is starting.'), product.productId ? { links: [{ label: 'Open this product', url: '/ui/products/' + encodeURIComponent(product.productId) }] } : undefined);
      if (prove && r.body.githubStepUrl) say('First, the fleet\'s GitHub Apps need to be on the repo:', { links: [{ label: 'Add them on GitHub', url: r.body.githubStepUrl }] });
      var question = r.body && r.body.repoQuestion;
      var saidRun = null;
      var outcome = function (x) {
        saidRun = x;
        if (x.state === 'succeeded') { say(x.result || 'Flo finished onboarding.'); sayProtection(x); }
        else if (x.state === 'failed') say(failureOf(x) || 'Flo could not finish onboarding.', { cls: 'warn' });
        sayPermission(runHelp(x));
      };
      if (run.progress && run.state !== 'succeeded' && run.state !== 'failed') say(run.progress);
      if (run.state === 'succeeded' || run.state === 'failed') outcome(run);
      else if (product.productId && !prove) {
        var poll = await api('GET', '/portal-api/products/' + encodeURIComponent(product.productId));
        var later = (poll.body && (poll.body.flowRun || (poll.body.product && poll.body.product.flowRun))) || {};
        if (later.progress && later.state !== 'succeeded' && later.state !== 'failed') say(later.progress);
        if (later.state === 'succeeded' || later.state === 'failed') outcome(later);
        if (later.state) run = later;
        question = (poll.body && poll.body.repoQuestion) || question;
      }
      clearAnswers();
      var saved = { id: product.productId, name: a.name, kind: a.kind, then: function () { return afterProductSaved(product.productId, a.name); } };
      if (question) return askRepo(saved, question);
      // A factory's onboarding run is followed here before anything else is asked.
      if (run.onboarding && run.onboarding.planned && (isGoing(run) || (run.state === 'failed' && runHelp(run)))) return showRepoRun(saved, { flowRun: run, product: product }, saidRun === run);
      await afterProductSaved(product.productId, a.name);
      return;
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save'; }
    var msg = (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || 'Save didn\'t work.';
    say(msg, { cls: 'warn' });
  }


  // ------------------------------------------- a repo that already exists (docs/guided-setup.md)

  // p: { id, name, then }. The server keeps what was decided, so this can be left and opened again from the product page.
  function repoApi(p, body) { return api('POST', '/portal-api/products/' + encodeURIComponent(p.id) + '/repo', body); }
  function repoAnswerProblem(r) { return (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || 'That didn\'t work. Try again in a moment.'; }
  function repoDone(p) {
    clearAnswers();
    if (p.id === TEST_PRODUCT_ID && !p.then) {
      chips([{ label: 'Next: back to fleet setup', cls: 'primary', go: function () { goTo(READINESS_PAGE); } }]);
      return markAsk();
    }
    return p.then ? p.then() : undefined;
  }
  function renameChip(p, q) { return { label: 'Use another name', go: function () { return askRepoName(p, q); } }; }
  function githubStep(url) {
    clearAnswers();
    chips([{ label: 'Continue', cls: 'primary', go: function () { goTo(url); } }]);
    return markAsk();
  }
  function askRepo(p, q) {
    clearAnswers();
    if (q.kind === 'claimed' && (p.kind === 'existing' || p.hasRepo)) {
      say('The repo ' + q.repo + ' already belongs to another product in this fleet, so it can\'t be used here.');
      return askOtherRepo(p, q);
    }
    if (q.kind === 'prove') {
      say((q.tried ? 'I could not see that ' + q.repo + ' is your team\'s, so it is not registered yet.' : 'Before I register ' + q.repo + ' for this product, show that it is your team\'s.')
        + (p.connectUrl ? ' One sign-in with GitHub does that.' : ' I give you a one-time code, and someone who may write to the repo posts it there.') + (q.board ? '\n' + q.board : ''));
      chips([
        p.connectUrl ? { label: 'Connect on GitHub', cls: 'primary', go: function () { goTo(p.connectUrl); } } : { label: 'Get a code', cls: 'primary', go: function () { return getRepoCode(p, q); } },
        { label: 'Use another repo', go: function () { return askOtherRepo(p, q); } },
      ].concat(p.hasRepo ? [{ label: 'Go on without it', go: async function () {
        var r = await repoApi(p, { action: 'drop-repo' });
        if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); return askRepo(p, q); }
        say('Okay. ' + q.repo + ' is left out.');
        return r.body.repoQuestion ? askRepo(p, r.body.repoQuestion) : repoDone(p);
      } }] : [], p.protectYes ? [{ label: 'Leave its branch rules as they are', go: async function () {
        var r = await repoApi(p, { action: 'leave' });
        if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); return askRepo(p, q); }
        p.protectYes = false;
        say('Okay. Flo will not protect the default branch of ' + q.repo + '.');
        return r.body.repoQuestion ? askRepo(p, r.body.repoQuestion) : repoDone(p);
      } }] : []));
      return markAsk();
    }
    if (q.kind === 'claimed') {
      say('The repo ' + q.repo + ' already belongs to another product in this fleet, so it can\'t be used here. Give this product\'s repo another name. The product\'s own name and ID stay as they are.');
      return askRepoName(p, q);
    }
    if (q.kind === 'protect' || (q.kind === 'not-proven' && p.kind === 'existing')) {
      say('Before Flo protects the default branch of ' + q.repo + ', show that the repo is yours. I give you a one-time code, and someone with admin permission on the repo posts it there.');
      chips([
        { label: 'Get a code', cls: 'primary', go: function () { return getRepoCode(p, q); } },
        { label: 'Leave the repo as it is', go: async function () {
          var r = await repoApi(p, { action: 'leave' });
          say(r.status === 200 ? 'Okay. Flo leaves the branch rules of ' + q.repo + ' as they are.' : repoAnswerProblem(r), r.status === 200 ? undefined : { cls: 'warn' });
          return repoDone(p);
        } },
      ]);
      return markAsk();
    }
    say((q.kind === 'not-proven' ? 'It is not proven that ' + q.repo + ' is yours.' : 'A repo named ' + q.repo + ' already exists.') + ' Flo changed nothing in it. What would you like to do?\n- If it is yours, prove it, and Flo goes on with it.\n- Or give this product\'s repo another name. The product\'s own name and ID stay as they are.');
    chips([{ label: 'It\'s ours', go: function () { return getRepoCode(p, q); } }, renameChip(p, q)]);
    markAsk();
  }
  function askOtherRepo(p, q) {
    chips(q.kind === 'prove' && !p.connectUrl ? [{ label: 'Get a code for ' + q.repo, go: function () { return getRepoCode(p, q); } }] : []);
    nameField({ label: 'Repository (owner/name)', check: function (v) { return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) ? '' : 'Write it as owner/name, like acme/widget-shop.'; },
      go: async function (v) {
        busy = true;
        clearAnswers();
        var r = await repoApi(p, { action: 'other-repo', repo: v });
        busy = false;
        if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); markAsk(); return askOtherRepo(p, q); }
        return r.body.repoQuestion ? askRepo(p, r.body.repoQuestion) : repoDone(p);
      } });
    markAsk();
  }
  function askRepoName(p, q) {
    chips(q.kind === 'claimed' || q.kind === 'other' ? [] : [{ label: 'It\'s ours', go: function () { return getRepoCode(p, q); } }]);
    nameField({ label: 'New repo name', check: function (v) { return /^[A-Za-z0-9_.-]+$/.test(v) ? '' : 'Just the repo name, like widget-shop-app. It stays in ' + q.repo.split('/')[0] + '.'; },
      go: async function (v) {
        busy = true;
        clearAnswers();
        var r = await repoApi(p, { action: 'rename', repoName: v });
        busy = false;
        if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); markAsk(); return askRepoName(p, q); }
        if (r.body.githubStepUrl) { say('Okay. Create the repo on GitHub as yourself. Flo then sets up the rest.'); return githubStep(r.body.githubStepUrl); }
        return showRepoRun(p, r.body);
      } });
    markAsk();
  }
  async function getRepoCode(p, q) {
    busy = true;
    var r = await repoApi(p, { action: 'code' });
    busy = false;
    var proof = r.status === 200 && r.body ? r.body.proof : null;
    if (!proof) { say(repoAnswerProblem(r), { cls: 'warn' }); return askRepo(p, q); }
    say('Here is your code for ' + proof.repo + ':\n' + proof.code + '\nSomeone ' + (q.kind === 'prove' ? 'who may write to ' : 'with admin permission on ') + proof.repo + ' opens a new issue there with this code in its description. By posting it they say that ' + (p.name || p.id) + ' may use the repo.\n- The code works once, only for this product, this repo and you, until ' + String(proof.expiresAt).replace('T', ' ').slice(0, 16) + ' UTC.\n- The issue must be new and not edited after it is opened.\n- Flo\'s GitHub App must be installed on the repo, and the repo\'s issues must be turned on.');
    return repoCodeChips(p, q);
  }
  function repoCodeChips(p, q) {
    var list = [{ label: 'It\'s posted, check it', cls: 'primary', go: function () { return p.kind === 'existing' || p.hasRepo ? checkRepoCode(p, q, true) : askProtectProven(p, q); } },
      { label: 'Get a new code', go: function () { return getRepoCode(p, q); } }];
    if (p.kind !== 'existing' && !p.hasRepo) list.push(renameChip(p, q));
    if (q.kind === 'prove') list.push({ label: 'Use another repo', go: function () { return askOtherRepo(p, q); } });
    chips(list);
    markAsk();
  }
  function askProtectProven(p, q) {
    say('One more question, for when the check shows the repo is yours. ' + protectRules(q.repo));
    chips([
      { label: 'Yes, protect it', value: 'yes', go: function () { return checkRepoCode(p, q, true); } },
      { label: 'No, leave it as it is', value: 'no', go: function () { return checkRepoCode(p, q, false); } },
    ]);
    markAsk();
  }
  async function checkRepoCode(p, q, protect) {
    busy = true;
    clearAnswers();
    var r = await repoApi(p, { action: 'check', protectBranch: protect });
    busy = false;
    if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); return repoCodeChips(p, q); }
    return showRepoRun(p, r.body);
  }
  // What Flo's run came to, or the way to look again while she works.
  function showRepoRun(p, b, alreadySaid) {
    b = b || {};
    var run = b.flowRun || {};
    p.connectUrl = b.connectUrl || '';
    if (b.product) { p.kind = b.product.kind; p.name = b.product.name; p.hasRepo = (b.product.repos || []).length > 0; p.protectYes = Boolean(b.product.branchProtectionYes); }
    if (['queued', 'running', 'stuck'].indexOf(run.state) >= 0) {
      var list = [{ label: 'See how it went', cls: 'primary', go: function () { return openRepo(p); } }];
      if (b.repoQuestion && b.repoQuestion.kind === 'protect') list.push({ label: 'Prove that the repo is yours', go: function () { return askRepo(p, b.repoQuestion); } });
      // A stuck check is not waited for: the server takes a new one, or another repo.
      if (run.state === 'stuck' && b.repoQuestion && b.repoQuestion.kind === 'prove') list.push({ label: 'Try again or use another repo', go: function () { return askRepo(p, b.repoQuestion); } });
      if (p.then && run.onboarding && run.onboarding.planned) list.push({ label: 'Go on without waiting', go: function () { clearAnswers(); return p.then(); } });
      chips(list);
      followRun(run, function () { return api('GET', '/portal-api/products/' + encodeURIComponent(p.id)); }, function (now) { return showRepoRun(p, now); }, p.name || p.id);
      return markAsk();
    }
    var help = runHelp(run);
    if (!alreadySaid) {
      if (run.state === 'succeeded') say(run.progress || run.result || 'Flo finished.');
      else say(failureOf(run) || run.progress || 'Flo did not finish.', { cls: 'warn' });
      if (help && run.state === 'succeeded') say('Where to remove it:', { links: permissionLinks(help) });
      else sayPermission(help);
    }
    if (b.repoQuestion) return askRepo(p, b.repoQuestion);
    // All that is missing is her open pull request: nobody starts her again, and "Look now" only makes her look at once.
    var open = (b.lookNow || !mayStartFlowAgain(run)) && b.startAgain;
    if (b.lookNow) say(open, { links: [{ label: 'Open the pull request', url: b.lookNow }] });
    else if (open) say('Flo did not finish setting the product up: ' + open, { cls: 'warn' });
    if (open || mayStartFlowAgain(run)) {
      var planned = run.onboarding && run.onboarding.planned && run.onboarding.planned.repo;
      chips([{ label: b.lookNow ? 'Look now' : 'Start Flo again', cls: 'primary', go: async function () {
        busy = true;
        var r = await repoApi(p, { action: 'retry' });
        busy = false;
        if (r.status !== 200) { say(repoAnswerProblem(r), { cls: 'warn' }); return showRepoRun(p, b); }
        return showRepoRun(p, r.body);
      } }].concat(p.kind === 'new' && planned && !(b.product && b.product.repos.length) ? [renameChip(p, { kind: 'other', repo: planned })] : [])
        .concat(p.id === TEST_PRODUCT_ID ? [{ label: 'Back to fleet setup', go: function () { goTo(READINESS_PAGE); } }] : []));
      return markAsk();
    }
    return repoDone(p);
  }
  async function openRepo(p) {
    busy = true;
    var r = await api('GET', '/portal-api/products/' + encodeURIComponent(p.id));
    busy = false;
    if (r.status !== 200) {
      say('I can\'t open that product. Only the people on its team can.', { cls: 'warn' });
      return clearAnswers();
    }
    return showRepoRun(p, r.body);
  }

  // ------------------------------------------- Thanos environment for a product (fleet admin only, #108)

  var ev = null; // environment draft
  var ENV_NAMES = ['devspace', 'dev', 'test', 'staging', 'prod'];
  var CREDENTIALS = {
    aws: [
      { label: 'Keymaster secret for Thanos', form: 'keymaster', field: 'Keymaster secret name', prefix: 'keymaster:thanos/', check: function (v) { return /^[A-Za-z0-9_.-]+$/.test(v) ? '' : 'Just the secret name, like aws-role.'; } },
      { label: 'Default AWS credentials where Thanos runs', form: 'aws-default', ref: 'aws-default' },
      { label: 'A named AWS profile', form: 'aws-profile', field: 'AWS profile name', prefix: 'aws-profile:', check: function (v) { return /^[A-Za-z0-9_./:@-]+$/.test(v) ? '' : 'Just the profile name, like thanos.'; } },
      { label: 'AWS keys in environment variables with a prefix', form: 'env', field: 'Environment variable prefix', prefix: 'env:', check: function (v) { return /^[A-Za-z0-9_./:@-]+$/.test(v) ? '' : 'Just the prefix, like THANOS.'; } },
    ],
    gcp: [
      { label: 'Keymaster secret for Thanos', form: 'keymaster', field: 'Keymaster secret name', prefix: 'keymaster:thanos/', check: function (v) { return /^[A-Za-z0-9_.-]+$/.test(v) ? '' : 'Just the secret name, like gcp-service-account.'; } },
      { label: 'Default Google credentials where Thanos runs', form: 'gcp-default', ref: 'gcp-default' },
      { label: 'A named gcloud account', form: 'gcp-account', field: 'gcloud account', prefix: 'gcp-account:', check: function (v) { return /^[A-Za-z0-9_./:@-]+$/.test(v) ? '' : 'Just the account name, like thanos@example-project.iam.gserviceaccount.com.'; } },
      { label: 'A service account key file named by an environment variable prefix', form: 'env', field: 'Environment variable prefix', prefix: 'env:', check: function (v) { return /^[A-Za-z0-9_./:@-]+$/.test(v) ? '' : 'Just the prefix, like THANOS.'; } },
    ],
  };
  var ENV_LABELS = { source: 'Cloud, region and environment', cloud: 'Cloud', region: 'Region', environment: 'Environment name', account: 'Account or project', number: 'Google Cloud project number', credential: 'Credential reference', access: 'Who may reach it', data: 'Data protection', https: 'Domain name for HTTPS' };

  function fleetDefault() {
    var c = (ctx.settings && ctx.settings.cloud) || {};
    return (c.target === 'aws' || c.target === 'gcp') && c.region && c.environment ? c : null;
  }
  function envProgress() {
    stepEl.textContent = 'Thanos environment';
    bar.style.width = '100%';
  }
  function saveEnvState() {
    step = 'env:' + (ev ? ev.q : 'start');
    try { sessionStorage.setItem(storeKey(), JSON.stringify({ a: a, step: step, sub: sub, f: f, fBase: fBase, ev: ev })); } catch (e) { /* private mode */ }
  }
  function envAsk(q) {
    ev.q = q;
    ev.changing = q === 'recap' ? false : ev.changing;
    envProgress();
    clearAnswers();
    saveEnvState();
    ENV[q]();
    markAsk();
  }
  function envNext(after) {
    if (ev.changing) { ev.changing = false; return envAsk('recap'); }
    var order = ev.source === 'default' ? ['start', 'account', 'number', 'credential', 'access', 'data', 'https', 'recap'] : ['start', 'cloud', 'region', 'environment', 'account', 'number', 'credential', 'access', 'data', 'https', 'recap'];
    if (ev.cloud !== 'aws') order = order.filter(function (q) { return q !== 'access'; });
    if (ev.cloud !== 'gcp') order = order.filter(function (q) { return q !== 'number'; });
    if (!needsDomain()) order = order.filter(function (q) { return q !== 'https'; });
    var i = order.indexOf(after);
    envAsk(order[i + 1] || 'recap');
  }
  function envLater() {
    say("Okay. Thanos can't create infrastructure for " + ev.name + " until an environment is recorded for it. A fleet admin can set it up later from the readiness list.");
    endEnv();
  }
  function endEnv() {
    step = 'saved';
    var forFleet = ev && ev.product === TEST_PRODUCT_ID;
    ev = null;
    clearAnswers();
    try { sessionStorage.removeItem(storeKey()); } catch (e) { /* ignore */ }
    if (forFleet) chips([{ label: 'Next: back to fleet setup', cls: 'primary', go: function () { goTo(READINESS_PAGE); } }]);
    else if (MODE === 'product') chips([{ label: 'Enable another product', cls: 'primary', go: startProduct }]);
  }
  var laterButton = function () { return { label: 'Set up later', go: envLater }; };

  var ENV = {};
  ENV.start = function () {
    var d = fleetDefault();
    say('Where should Thanos create the cloud infrastructure for ' + ev.name + '? Thanos needs cloud credentials and an environment where he can create infrastructure.');
    var list = [];
    if (d) list.push({ label: 'The fleet default: ' + CLOUD_NAMES[d.target] + ' / ' + d.region + ' / ' + d.environment, cls: 'primary', go: function () {
      ev.source = 'default'; ev.cloud = d.target; ev.region = d.region; ev.environment = d.environment; envNext('start');
    } });
    list.push({ label: "Choose this product's cloud, region and environment", go: function () { ev.source = 'choose'; envNext('start'); } });
    list.push(laterButton());
    chips(list);
  };
  ENV.cloud = function () {
    say('Which cloud should Thanos use for ' + ev.name + '?');
    var list = ['aws', 'gcp'].map(function (c) {
      return { label: CLOUD_NAMES[c], value: c, cls: c === ev.cloud ? 'keep' : '', go: function () {
        if (ev.cloud !== c) { ev.account = ''; if (ev.credentialCloud !== c) ev.credentialRef = ''; }
        ev.cloud = c;
        if (ev.region && REGIONS[c].indexOf(ev.region) < 0) ev.region = '';
        envNext('cloud');
      } };
    });
    chips(list);
  };
  ENV.region = function () {
    say('Which region should Thanos use for ' + ev.name + '?');
    var list = keepButton(ev.region, '', function () { envNext('region'); });
    (REGIONS[ev.cloud] || []).forEach(function (r) { if (r !== ev.region) list.push({ label: r, value: r, go: function () { ev.region = r; envNext('region'); } }); });
    chips(list);
    nameField({ label: 'Another region', check: function (v) { return SLUG.test(v) ? '' : 'A region is a lowercase slug, like us-east-1.'; }, go: function (v) { ev.region = v; envNext('region'); } });
  };
  ENV.environment = function () {
    say('What is the environment name for ' + ev.name + '?');
    var list = keepButton(ev.environment, '', function () { envNext('environment'); });
    ENV_NAMES.forEach(function (n) { if (n !== ev.environment) list.push({ label: n, value: n, go: function () { ev.environment = n; envNext('environment'); } }); });
    chips(list);
    nameField({ label: 'Another environment name', check: function (v) { return SLUG.test(v) ? '' : 'An environment name is a lowercase slug, like test.'; }, go: function (v) { ev.environment = v; envNext('environment'); } });
  };
  ENV.account = function () {
    var aws = ev.cloud === 'aws';
    say('Which ' + (aws ? 'AWS account' : 'Google Cloud project') + " should Thanos create " + ev.name + "'s infrastructure in?");
    chips(keepButton(ev.account, '', function () { envNext('account'); }).concat([laterButton()]));
    nameField({ label: aws ? 'AWS account ID' : 'Google Cloud project ID', max: 30,
      check: function (v) { return aws ? (/^[0-9]{12}$/.test(v) ? '' : 'An AWS account ID is 12 digits.') : (/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(v) ? '' : 'A Google Cloud project ID is 6 to 30 lowercase letters, digits and hyphens, starting with a letter.'); },
      go: function (v) { if (ev.account !== v) ev.projectNumber = ''; ev.account = v; envNext('account'); } });
  };
  // Google asks for the number, not only the id, when one of Thanos's CI jobs signs in (docs/agent-ci-jobs.md).
  ENV.number = function () {
    say('What is the number of the Google Cloud project ' + ev.account + '? It is on the project\'s welcome page in the Google Cloud console, under the project ID. Thanos needs it on a factory. When another product already uses this project, leave it out and I take it from there.');
    var list = keepButton(ev.projectNumber, '', function () { envNext('number'); });
    list.push({ label: 'Leave it out', go: function () { ev.projectNumber = ''; envNext('number'); } });
    chips(list);
    nameField({ label: 'Project number', max: 20, check: function (v) { return /^[1-9][0-9]{5,19}$/.test(v) ? '' : 'A project number has digits only, like 123456789012.'; }, go: function (v) { ev.projectNumber = v; envNext('number'); } });
  };
  ENV.credential = function () {
    if (sub === 'name' && ev.credChoice) return envCredentialName();
    say('Which credential should Thanos use for ' + CLOUD_NAMES[ev.cloud] + '? Only a reference is stored, never the credential itself.');
    var list = keepButton(ev.credentialRef, '', function () { envNext('credential'); });
    (CREDENTIALS[ev.cloud] || []).forEach(function (c) {
      list.push({ label: c.label, value: c.form, go: function () {
        if (c.ref) { ev.credentialRef = c.ref; ev.credentialCloud = ev.cloud; return envNext('credential'); }
        ev.credChoice = c.form;
        sub = 'name';
        envAsk('credential');
      } });
    });
    chips(list.concat([laterButton()]));
  };
  function envCredentialName() {
    var c = (CREDENTIALS[ev.cloud] || []).filter(function (x) { return x.form === ev.credChoice; })[0];
    if (!c) { sub = null; return envAsk('credential'); }
    say('What is the ' + ({ 'AWS profile name': 'AWS profile name', 'Keymaster secret name': 'Keymaster secret name', 'gcloud account': 'gcloud account', 'Environment variable prefix': 'environment variable prefix' }[c.field] || c.field) + '? The reference will be ' + c.prefix + '<' + ({ 'AWS profile name': 'profile name', 'Keymaster secret name': 'secret name', 'gcloud account': 'account', 'Environment variable prefix': 'prefix' }[c.field] || 'name') + '>.');
    chips([{ label: 'Back to the credential choices', go: function () { sub = null; envAsk('credential'); } }]);
    nameField({ label: c.field, max: 120, check: c.check, go: function (v) { ev.credentialRef = c.prefix + v; ev.credentialCloud = ev.cloud; sub = null; envNext('credential'); } });
  }
  // The same rule as addressRange in thanos/src/record.ts, which decides when it is saved.
  function isAddressRange(v) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/.exec(v);
    if (!m) return false;
    var bits = m[5] === undefined ? 32 : Number(m[5]);
    return m.slice(1, 5).every(function (n) { return Number(n) <= 255; }) && bits >= 8 && bits <= 32;
  }
  function addressList(v) { return v.split(',').map(function (x) { return x.trim(); }).filter(Boolean); }
  ENV.access = function () {
    say('Which addresses may reach ' + ev.name + ' on AWS? Thanos lets in only these and does not create it without any. Include the people who look at it, the factory Tessa tests from, and the job that deploys it.');
    var list = keepButton((ev.allowedFrom || []).join(', '), '', function () { envNext('access'); });
    list.push({ label: "I'll give them later", go: function () { envNext('access'); } });
    chips(list);
    nameField({ label: 'Allowed addresses, separated by commas', max: 1000,
      check: function (v) {
        var all = addressList(v);
        if (all.length > 50) return 'At most 50 addresses.';
        return all.length && all.every(isAddressRange) ? '' : 'Each one is an IPv4 address or a range no wider than /8, like 203.0.113.7 or 203.0.113.0/24.';
      },
      go: function (v) { ev.allowedFrom = addressList(v); envNext('access'); } });
  };
  var DATA_PROTECTION = { yes: 'Yes, protect the data', no: 'No, it can be removed with its data' };
  function dataAnswer() { return ev.protectData === true ? 'yes' : ev.protectData === false ? 'no' : ''; }
  // On AWS protected data is served over HTTPS only, which needs a name. Google Cloud gives each app one.
  function needsDomain() { return ev.cloud === 'aws' && ev.protectData === true; }
  function domainText() { return ev.domain ? ev.domain + ', ' + ev.hostedZone : ''; }
  function domainParts(v) { var p = addressList(v); return { domain: (p[0] || '').toLowerCase(), hostedZone: p[1] || '', count: p.length }; }
  ENV.https = function () {
    say('Which domain name should people open for ' + ev.name + '? With its data protected it answers HTTPS only, so Thanos needs a name and the Route 53 hosted zone it is in. He makes the certificate, the address and a load balancer, which costs about $16 to $25 a month.');
    var list = keepButton(domainText(), '', function () { envNext('https'); });
    list.push({ label: "I'll give them later", go: function () { envNext('https'); } });
    chips(list);
    nameField({ label: 'Domain name and hosted zone id, separated by a comma', max: 120,
      check: function (v) {
        var p = domainParts(v);
        return p.count === 2 && /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(p.domain) && p.domain.length <= 64 && /^Z[A-Z0-9]{5,31}$/.test(p.hostedZone) ? '' : 'Like notes.example.com, Z0123456789ABCDEFGHIJ.';
      },
      go: function (v) { var p = domainParts(v); ev.domain = p.domain; ev.hostedZone = p.hostedZone; envNext('https'); } });
  };
  ENV.data = function () {
    say('Should the database of ' + ev.name + ' be protected from loss? Protected means it cannot be deleted until a person asks for that and Thanos turns the protection off first, and its backups are kept for 14 days.' + (ev.cloud === 'aws' ? ' It is then also served over HTTPS only, which needs a domain name in Route 53.' : ''));
    say('Protected or not, pull requests deployed to this environment run against this database, so their code can change or delete what is in it. Keep data you cannot lose somewhere else.', { cls: 'warn' });
    var cur = dataAnswer();
    var list = keepButton(cur, DATA_PROTECTION[cur], function () { envNext('data'); });
    Object.keys(DATA_PROTECTION).forEach(function (k) {
      if (k !== cur) list.push({ label: DATA_PROTECTION[k], value: k, go: function () { ev.protectData = k === 'yes'; if (needsDomain() && !ev.domain) ev.changing = false; envNext('data'); } });
    });
    chips(list);
  };
  function envQuestions() {
    return (ev.source === 'default' ? ['source', 'account'] : ['source', 'cloud', 'region', 'environment', 'account']).concat(ev.cloud === 'gcp' ? ['number'] : [], ['credential'], ev.cloud === 'aws' ? ['access'] : [], ['data'], needsDomain() ? ['https'] : []);
  }
  function envValue(k) {
    switch (k) {
      case 'source': return ev.source === 'default' ? 'The fleet default: ' + CLOUD_NAMES[ev.cloud] + ' / ' + ev.region + ' / ' + ev.environment : "This product's own";
      case 'cloud': return CLOUD_NAMES[ev.cloud] || '(not set)';
      case 'region': return ev.region || '(not set)';
      case 'environment': return ev.environment || '(not set)';
      case 'account': return ev.account || '(not set)';
      case 'number': return ev.projectNumber || '(left out)';
      case 'credential': return ev.credentialRef || '(not set)';
      case 'data': return DATA_PROTECTION[dataAnswer()] || '(not answered: not protected)';
      case 'https': return domainText() || '(not set: Thanos will not create it)';
      case 'access': return (ev.allowedFrom || []).join(', ') || '(not set: Thanos will not create it)';
    }
    return '';
  }
  ENV.recap = function () {
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', 'Here is where Thanos will create infrastructure for ' + ev.name + '. Check it, then save. Use Change to pick a different answer.'));
    var dl = el('dl');
    envQuestions().forEach(function (k) {
      dl.appendChild(el('dt', '', k === 'account' ? (ev.cloud === 'aws' ? 'AWS account' : 'Google Cloud project') : ENV_LABELS[k]));
      var dd = el('dd', '', envValue(k) + ' ');
      var ch = el('button', 'chip', 'Change');
      ch.type = 'button';
      ch.setAttribute('data-change', 'env-' + k);
      ch.style.padding = '2px 10px';
      ch.style.fontSize = '12px';
      ch.addEventListener('click', function () {
        if (busy) return;
        ev.changing = true;
        sub = null;
        if (k === 'source') { ev.changing = false; return envAsk('start'); }
        envAsk(k);
      });
      dd.appendChild(ch);
      dl.appendChild(dd);
    });
    card.appendChild(dl);
    var save = el('button', 'save', 'Save environment');
    save.type = 'button';
    save.addEventListener('click', saveEnv);
    card.appendChild(save);
    log.appendChild(card);
    chips([laterButton()]);
    scroll();
  };
  async function saveEnv(e) {
    if (busy) return;
    busy = true;
    var btn = e && e.currentTarget;
    if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
    var body = { cloud: ev.cloud, account: ev.account, region: ev.region, environment: ev.environment, credentialRef: ev.credentialRef, allowedFrom: ev.cloud === 'aws' ? ev.allowedFrom || [] : [] };
    if (ev.cloud === 'gcp' && ev.projectNumber) body.projectNumber = ev.projectNumber;
    if (dataAnswer()) body.protectData = ev.protectData;
    if (needsDomain() && ev.domain) { body.domain = ev.domain; body.hostedZone = ev.hostedZone; }
    var r = await api('PUT', '/portal-api/thanos-environments/' + encodeURIComponent(ev.product), body);
    busy = false;
    if (r.status === 200) {
      var s = (r.body && r.body.saved && r.body.saved.environment) || {};
      say('Saved. Thanos will use ' + CLOUD_NAMES[s.cloud] + ' ' + s.account + ' / ' + s.region + ' / environment ' + s.environment + ' for ' + ev.name + ', with credential reference ' + s.credentialRef + '. The readiness list now checks whether that credential reaches the cloud.');
      if (r.body.saved.needs) say('One thing is left before Thanos can create it: ' + ((r.body.saved.missing || {}).allowedFrom ? 'no addresses may reach it yet. Say which ones may.' : 'with its data protected it answers HTTPS only, so give it a domain name.'), { cls: 'warn' });
      if (!ctx.settings || !ctx.settings.thanos || ctx.settings.thanos.deploys !== 'yes') say('Thanos creates and deploys nothing yet: "Let Thanos create and deploy" is not turned on in fleet setup.', { cls: 'warn', links: [{ label: 'Open fleet setup', url: FLEET_PAGE }] });
      endEnv();
      return;
    }
    if (btn) { btn.disabled = false; btn.textContent = 'Save environment'; }
    if (r.status === 403) { say("Only a fleet admin can set up Thanos's environment for a product.", { cls: 'warn' }); return endEnv(); }
    var msg = (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || "Saving the environment didn't work.";
    say(msg, { cls: 'warn' });
    markAsk();
  }

  async function startEnvSetup(productId, name, prefillFromGuidelines) {
    var r = await api('GET', '/portal-api/thanos-environments/' + encodeURIComponent(productId));
    var cur = r.status === 200 ? r.body : null;
    ev = { product: productId, name: name || productId, q: 'start', source: '', cloud: '', region: '', environment: '', account: '', credentialRef: '', changing: false };
    if (cur && cur.recorded && cur.environment) {
      var c = cur.environment;
      ev.cloud = c.cloud; ev.region = c.region; ev.environment = c.environment; ev.account = c.account; ev.projectNumber = c.projectNumber || ''; ev.credentialRef = c.credentialRef; ev.credentialCloud = c.cloud; ev.allowedFrom = c.allowedFrom || []; ev.protectData = c.protectData; ev.domain = c.domain; ev.hostedZone = c.hostedZone; ev.source = 'choose';
      say('An environment is already recorded for ' + ev.name + ': ' + CLOUD_NAMES[c.cloud] + ' ' + c.account + ' / ' + c.region + ' / environment ' + c.environment + ', credential reference ' + c.credentialRef + '.');
      if (cur.needs) return envAsk((ev.allowedFrom || []).length ? 'https' : 'access');
    } else if (prefillFromGuidelines && fleetDefault()) {
      // The fleet's test product: cloud, region and environment come from the saved guidelines; the account and
      // credential reference are not in them, so those are the questions left.
      var d = fleetDefault();
      ev.source = 'default'; ev.cloud = d.target; ev.region = d.region; ev.environment = d.environment;
      say('Cloud, region and environment for ' + ev.name + ' come from the saved new-product guidelines: ' + CLOUD_NAMES[d.target] + ' / ' + d.region + ' / ' + d.environment + '. ' + (d.target === 'aws' ? 'Four questions are left: the cloud account, the credential reference, who may reach it and whether its data is protected.' : 'Four questions are left: the project, its number, the credential reference and whether its data is protected.'));
      return envAsk('account');
    }
    envAsk('start');
  }

  async function afterProductSaved(productId, name) {
    if (!productId) return;
    if (!ctx.isAdmin) {
      say('Thanos deploys ' + (name || productId) + " in the fleet's cloud account, which a fleet admin connects once. The product's page says when that is still to do.");
      return;
    }
    var r = await api('GET', '/portal-api/thanos-environments/' + encodeURIComponent(productId));
    if (r.status === 200 && r.body && r.body.shared) {
      var f = r.body.environment;
      say('Thanos deploys ' + (name || productId) + " in the fleet's cloud: " + CLOUD_NAMES[f.cloud] + ' ' + f.account + ' / ' + f.region + ' / environment ' + f.environment + ". He creates what it needs while its first story is built. To give it a cloud account of its own, choose Set up Thanos's environment.");
      return;
    }
    if (r.status === 200 && r.body && r.body.recorded) {
      var c = r.body.environment;
      say('Thanos environment for ' + (name || productId) + ': ' + CLOUD_NAMES[c.cloud] + ' ' + c.account + ' / ' + c.region + ' / environment ' + c.environment + ', credential reference ' + c.credentialRef + '.');
    } else if (r.status === 200) {
      say('No environment is recorded yet for Thanos to create infrastructure for ' + (name || productId) + '.');
    }
    await startEnvSetup(productId, name);
  }

  // The name question is followed by the two purpose questions; STEPS keeps 'name' as one checklist item.
  var realNext = next;
  next = function (after) {
    if (after === 'name' && step === 'name' && !changing) {
      return ask('purpose');
    }
    return realNext(after);
  };

  function resume(saved) {
    a = saved.a || freshProduct();
    f = saved.f || null;
    fBase = saved.fBase || null;
    var s = saved.step || '';
    // A fleet configuration draft from this session is used only while the saved settings are the ones it started
    // from. If someone saved the fleet configuration since, start again from what is saved, so nothing is overwritten.
    if (s.indexOf('fleet:') === 0 && ctx.isAdmin && f && fBase !== JSON.stringify(ctx.settings)) {
      say(fBase ? 'The fleet configuration was saved since you started these answers, so I\'m starting again from what is saved now.'
        : 'I can\'t tell whether the fleet configuration was saved since you started these answers, so I\'m starting again from what is saved now.', { cls: 'warn' });
      return startFleetConfig();
    }
    say('I still have the answers from this session.');
    if (MODE === 'product') {
      if (s.indexOf('env:') === 0 && ctx.isAdmin && saved.ev) return resumeEnv(saved.ev, s);
      if (handlers[s]) return ask(s, saved.sub);
      if (s === 'recap') return recap();
      return begin();
    }
    if (s.indexOf('fleet:') === 0 && ctx.isAdmin && f) {
      applyFleetDefaults(f);
      var k = s.slice(6);
      if (k === 'recap' || !FLEET[k]) return fleetRecap();
      return askFleet(k);
    }
    if (s === 'saved' && ctx.isAdmin) return startMenu();
    if (s === 'readiness' && ctx.isAdmin) return showReadiness();
    if (s === 'start' && ctx.isAdmin) return startMenu();
    return begin();
  }
  function resumeEnv(saved, s) {
    ev = saved;
    say('Let us finish setting up where Thanos creates infrastructure for ' + ev.name + '.');
    var q = s.slice(4);
    return envAsk(ENV[q] ? q : 'start');
  }

  // ---------------------------------------------------------------- the chat about an idea
  // The conversation is kept by the portal, for the whole team of the product (docs/archie-intent-map.md, section 12). This only
  // shows it and says what the person chose.
  var idea = { url: '', shown: 0, wait: null, tries: 0 };
  function ideaForm(label, button, action) {
    var typed = action === 'say' ? idea.typed : '';
    idea.typed = '';
    var form = el('form', 'nameform');
    var field = el('label', '', label);
    var text = el('textarea');
    text.id = field.htmlFor = 'idea-text';
    text.maxLength = 4000;
    text.value = typed || '';
    if (action === 'say') idea.text = text;
    text.setAttribute('rows', '2');
    var btn = el('button', '', button);
    btn.type = 'submit';
    [field, text, btn].forEach(function (n) { form.appendChild(n); });
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (text.value.trim()) ideaPost({ action: action, message: text.value });
    });
    text.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); form.requestSubmit(); }
    });
    answersEl.appendChild(form);
    if (text.focus) text.focus({ preventScroll: true });
    scroll();
  }
  function summaryBox(s) {
    var b = el('div', 'msg flow recap');
    b.setAttribute('data-summary', String(s.version));
    b.appendChild(el('strong', '', s.summary.title));
    var dl = el('dl');
    [['Who it is for', [s.summary.who]], ['What they can do', s.summary.can], ['Not included', s.summary.notIncluded.length ? s.summary.notIncluded : ['Nothing was named']], ['Done when', s.summary.doneWhen]].forEach(function (row) {
      dl.appendChild(el('dt', '', row[0]));
      var dd = el('dd');
      row[1].forEach(function (t) { dd.appendChild(el('div', '', t)); });
      dl.appendChild(dd);
    });
    b.appendChild(dl);
    if (s.confirmedAt) b.appendChild(el('small', '', 'Version ' + s.version + ', confirmed by ' + s.confirmedBy + ' on ' + s.confirmedAt.slice(0, 16).replace('T', ' ') + ' UTC'));
    log.appendChild(b);
  }
  function showIdea(v) {
    if (idea.wait) idea.wait.remove();
    idea.wait = idea.text = null;
    idea.last = JSON.stringify(v);
    // Another chat was started, or a summary shown before is confirmed now: show the conversation again.
    var key = v.messages.length ? v.messages[0].at : '';
    if (idea.key !== key || idea.step !== v.step || v.messages.length < idea.shown) { log.textContent = ''; idea.shown = 0; }
    if (!idea.shown) say('Hi, I\'m Flo. What do you need for ' + v.productName + '? Tell me in your own words.');
    v.messages.slice(idea.shown).forEach(function (m) {
      if (m.from === 'person') me(m.text, m.who); else say(m.text);
      if (m.summary) summaryBox(m.summary);
    });
    idea.shown = v.messages.length;
    idea.key = key;
    idea.step = v.step;
    var n = v.step === 'start' ? 0 : v.step !== 'archie' ? 1 : v.archie.maps.length ? 3 : 2;
    ['told', 'confirmed', 'drawn'].forEach(function (k, i) { tick(k, i < n); });
    if (stepEl) stepEl.textContent = n === 3 ? 'Done' : 'Step ' + (n + 1) + ' of 3';
    if (bar) bar.style.width = Math.round(((n === 3 ? 3 : n + 1) / 3) * 100) + '%';
    var may = function (action) { return v.actions.indexOf(action) >= 0; };
    var again = { label: 'Try again', cls: 'primary', silent: true, go: function () { return ideaPost({ action: 'retry' }); } };
    var fresh = { label: 'Start a new idea', silent: true, go: function () { clearAnswers(); ideaForm('Your new idea', 'Send', 'new'); } };
    clearAnswers();
    if (v.step === 'flo') return ideaWait(say('Flo is thinking. Her answer comes here by itself.'));
    if (v.step === 'failed') say(v.problem, { cls: 'warn' });
    if (v.note) say(v.note);
    if (v.step === 'archie') {
      var a = v.archie, bad = may('retry');
      var line = say(a.text, { cls: bad ? 'warn' : '', links: a.maps.map(function (m) { return { label: 'Draft intent map "' + m.title + '"', url: m.href }; }) });
      chips(bad ? [again, fresh] : a.maps.length ? [fresh] : []);
      if (!bad && !a.maps.length && a.state !== 'succeeded') return ideaWait(line);
      return ideaWatch();
    }
    if (v.step === 'summary') {
      var version = v.messages[v.messages.length - 1].summary.version;
      chips([
        { label: 'That\'s right', cls: 'primary', silent: true, go: function () { return ideaPost({ action: 'confirm', version: version }); } },
        { label: 'Change it', silent: true, go: function () { return ideaPost({ action: 'change', version: version }); } },
      ]);
      return ideaWatch();
    }
    if (may('retry')) chips([again, fresh]);
    ideaForm(v.step === 'start' ? 'Your idea' : 'Your answer', 'Send', 'say');
    ideaWatch();
  }
  // Somebody else on the team may be writing here too. What is typed stays when the chat goes on.
  function ideaWatch() {
    ideaLater(30000, function (v) {
      // What is being sent now is not typed text to keep.
      if (busy) return ideaWatch();
      if (!v || JSON.stringify(v) === idea.last) return ideaWatch();
      idea.typed = (idea.text && idea.text.value) || idea.typed;
      showIdea(v);
    });
  }
  function ideaLater(ms, then) {
    var mine = ++following;
    if (typeof window === 'undefined' || !window.setTimeout) return;
    window.setTimeout(async function () {
      if (mine !== following) return;
      var r;
      try { r = await api('GET', idea.url); } catch (e) { r = { status: 0 }; }
      if (mine === following && r.status !== 401) then(r.status === 200 ? r.body : null);
    }, ms);
  }
  function ideaWait(line) {
    idea.wait = line;
    idea.tries += 1;
    ideaLater(idea.tries < 60 ? 3000 : 15000, function (v) { if (v) showIdea(v); else ideaWait(line); });
  }
  async function ideaPost(body) {
    if (busy) return;
    busy = true;
    var r;
    try { r = await api('POST', idea.url, body); } catch (e) { r = { status: 0 }; }
    busy = false;
    idea.tries = 0;
    if (r.status === 200) {
      idea.typed = '';
      return showIdea(r.body);
    }
    if (r.status === 401) return;
    // What was typed stays in its field, unless the chat went on meanwhile.
    var v = r.body && r.body.chat;
    if (v && r.status === 409) showIdea(v);
    say(r.body && r.body.errors ? r.body.errors.join(' ') : 'The portal did not answer. Try again.', { cls: 'warn' });
  }
  async function ideaChat() {
    idea.url = '/portal-api/products/' + encodeURIComponent(document.body.getAttribute('data-product')) + '/chat';
    var r = await api('GET', idea.url);
    if (r.status === 200) return showIdea(r.body);
    if (r.status !== 401) say(r.body && r.body.errors ? r.body.errors.join(' ') : 'The portal did not answer. Reload the page in a moment.', { cls: 'warn' });
  }

  function begin() {
    if (MODE === 'product') {
      say('Hi, I\'m Flo and I\'ll be your scrum master.');
      // From fleet setup's readiness list: a fleet admin sets up where Thanos creates a product's infrastructure.
      if (/[?&]thanos=1/.test(location.search)) {
        if (ctx.isAdmin && /[?&]product=fleet-test-product(&|$)/.test(location.search)) return startEnvSetup(TEST_PRODUCT_ID, 'the fleet\'s test product', true);
        if (ctx.isAdmin) return pickEnvProduct();
        say("A fleet admin sets up where Thanos creates a product's infrastructure.");
      }
      say('Let\'s enable your product for the fleet, so the fleet\'s agents can work on it.');
      return ask('kind');
    }
    // Fleet setup is for the fleet admin; the portal sends anyone else to product onboarding.
    if (!ctx.isAdmin) {
      say('Fleet setup is for the fleet admin. To enable your product for the fleet, go to product onboarding.', { links: [{ label: 'Enable your product for the fleet', url: PRODUCT_PAGE }] });
      return;
    }
    var wantsFleet = /[?&]fleet=1/.test(location.search);
    if (wantsFleet || !fleetConfigDone()) {
      say('Hi, I\'m Flo. First, let\'s make sure the fleet is set up.');
      return startFleetConfig(!wantsFleet && ctx.newProductConfigured ? 'missing' : undefined);
    }
    say('Hi, I\'m Flo and I\'ll be your scrum master.');
    return startMenu();
  }

  (async function start() {
    var r = await refreshContext(true);
    if (r.status !== 200) {
      say('I can\'t start right now: ' + (r.status === 401 ? 'your sign-in has expired. Sign in again to continue.' : 'the portal didn\'t answer. Reload the page in a moment.'),
        r.status === 401 ? { links: [{ label: 'Sign in', url: '/auth/login' }] } : undefined);
      return;
    }
    if (who) who.textContent = ctx.principal || '';
    paintBrand(ctx.company);
    document.body.classList.add('flow-in');
    if (MODE === 'idea') return ideaChat();
    var moved = moveOldProductAnswers();
    if (moved && MODE !== 'product') say('Your unfinished product answers are kept on product onboarding.', { links: [{ label: 'Go on with your product', url: PRODUCT_PAGE }] });
    // Back from GitHub (or a GitHub App setup page): go straight to the GitHub Apps step.
    if (MODE !== 'product' && ctx.isAdmin && /[?&]apps=1/.test(location.search)) {
      say('Welcome back. Here are the fleet agents\' GitHub Apps.');
      return showGitHubApps();
    }
    // A link straight to the fleet budget step.
    if (MODE !== 'product' && ctx.isAdmin && /[?&]budget=1/.test(location.search)) return showFleetBudget();
    // A link straight back to fleet readiness, without starting the fleet configuration questions.
    if (MODE !== 'product' && ctx.isAdmin && /[?&]readiness=1(&|$)/.test(location.search)) return showReadiness();
    // A link straight to the products' teams, from the notice that new products are paused.
    if (MODE !== 'product' && ctx.isAdmin && /[?&]teams=1(&|$)/.test(location.search)) return showSetupApproval();
    // A link straight to the fleet's test product step.
    if (MODE !== 'product' && ctx.isAdmin && /[?&]testproduct=1/.test(location.search)) return showFleetTestProduct();
    // From a product's page: what the team still has to say about its repo.
    var about = MODE === 'product' && /[?&]repo=([a-z0-9-]+)(?:&|$)/.exec(location.search);
    if (about) return openRepo({ id: about[1] });
    var saved = loadAnswers();
    if (saved && saved.step) return resume(saved);
    begin();
  })();
})();

