// Flow's guided setup chat. Fixed questions, no model. Every portal call uses the signed-in session cookie.
(function () {
  var REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  var HANDLE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;

  function slugify(name) {
    return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);
  }

  var $ = function (id) { return document.getElementById(id); };
  var log = $('flow-log'), chipsEl = $('flow-chips'), form = $('flow-form'), input = $('flow-input'), who = $('who');
  var ctx = null;
  var a = { repos: [], kind: '', name: '', purpose: '', scope_id: '', techLead: '', pm: '' };
  var step = null, sub = null, busy = false;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function scroll() { log.scrollTop = log.scrollHeight; }
  function say(text, extra) {
    var b = el('div', 'msg flow' + (extra && extra.cls ? ' ' + extra.cls : ''));
    String(text).split('\n').forEach(function (line, i) {
      if (i) b.appendChild(el('br'));
      b.appendChild(document.createTextNode(line));
    });
    if (extra && extra.links) extra.links.forEach(function (l) {
      var p = el('div');
      var x = el('a', '', l.label);
      x.href = l.url;
      p.appendChild(x);
      b.appendChild(p);
    });
    log.appendChild(b);
    scroll();
    return b;
  }
  function me(text) { log.appendChild(el('div', 'msg me', text)); scroll(); }
  function chips(list) {
    chipsEl.textContent = '';
    (list || []).forEach(function (c) {
      var b = el('button', 'chip', c.label);
      b.type = 'button';
      b.addEventListener('click', function () { if (busy) return; me(c.label); c.go(); });
      chipsEl.appendChild(b);
    });
    scroll();
  }
  function tick(key, done) {
    var li = document.querySelector('[data-check="' + key + '"]');
    if (li) li.classList.toggle('done', !!done);
  }
  function storeKey() { return 'portal-setup:' + ((ctx && ctx.principal) || ''); }
  function saveAnswers() {
    try { sessionStorage.setItem(storeKey(), JSON.stringify({ a: a, step: step, sub: sub })); } catch (e) { /* private mode */ }
  }
  function loadAnswers() {
    try { return JSON.parse(sessionStorage.getItem(storeKey()) || 'null'); } catch (e) { return null; }
  }

  async function api(method, path, body) {
    var r = await fetch(path, {
      method: method,
      credentials: 'same-origin',
      redirect: 'error',
      headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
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

  var handlers = {};
  function ask(key, s) {
    step = key;
    sub = s || null;
    chips([]);
    saveAnswers();
    handlers[key].ask();
  }
  function next(after) {
    var order = ['kind', 'name', 'code', 'people'];
    var n = order[order.indexOf(after) + 1];
    if (!n) return recap();
    ask(n);
  }

  handlers.kind = {
    ask: function () {
      say('Is this an existing project, with code already in GitHub, or a brand-new one?');
      chips([
        { label: 'Existing project', go: function () { a.kind = 'existing'; tick('kind', true); next('kind'); } },
        { label: 'Brand-new project', go: function () { a.kind = 'new'; tick('kind', true); next('kind'); } },
      ]);
    },
    text: function (t) {
      if (/new|fresh|scratch/i.test(t)) { a.kind = 'new'; tick('kind', true); return next('kind'); }
      if (/exist|have|already|old/i.test(t)) { a.kind = 'existing'; tick('kind', true); return next('kind'); }
      say('Just tell me "existing" or "new".');
    },
  };

  handlers.name = {
    ask: function () {
      if (sub === 'purpose') {
        say('And who is ' + a.name + ' for? One sentence on what it does and for whom.');
        return;
      }
      say("What's the product, and who is it for?");
    },
    text: async function (t) {
      if (sub === 'purpose') { a.purpose = t; sub = null; return showId(); }
      var m = /^(.+?)\s*(?:,\s+|\s+(?:-|\u2013|\u2014|:)\s+)(.+)$/.exec(t.trim());
      a.name = (m ? m[1] : t).trim();
      if (!slugify(a.name)) return say('I need a name with at least one letter or digit.');
      if (m) { a.purpose = m[2].trim(); return showId(); }
      sub = 'purpose';
      handlers.name.ask();
    },
  };

  async function showId() {
    var base = slugify(a.name), id = base, n = 1, r = null;
    busy = true;
    chips([]);
    for (;;) {
      r = await api('GET', '/portal-api/scope-available?id=' + encodeURIComponent(id));
      if (r.status !== 200 || (r.body && r.body.available) || n >= 20) break;
      n += 1;
      id = base + '-' + n;
    }
    busy = false;
    a.scope_id = id;
    say('Its short ID will be "' + id + '".' + (r && r.status !== 200 ? " (I couldn't confirm it's free just now; I'll check again when you save.)" : ''));
    tick('name', true);
    next('name');
  }

  handlers.code = {
    ask: function () {
      if (a.kind === 'new') return askNew();
      say('Where does the code live? Give me the GitHub repo as owner/name.');
    },
    text: async function (t) {
      if (a.kind === 'new' && sub !== 'repos') return say('Use the buttons above, or name a repo you already have.');
      var repo = String(t || '').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/$/, '');
      if (!REPO.test(repo)) return say("That doesn't look like a GitHub repo. I need it as owner/name, like acme/web-app.");
      a.repos = [repo];
      checkRepos();
    },
  };

  async function askNew() {
    busy = true;
    var r = await api('GET', '/portal-api/new-product/plan?' + new URLSearchParams({ name: a.name, scope_id: a.scope_id, purpose: a.purpose || '' }));
    busy = false;
    var p = r.body || {};
    if (r.status !== 200) {
      say("I couldn't load the new-product plan just now.");
      return chips([{ label: 'Try again', go: askNew }, { label: 'Use an existing repo instead', go: function () { a.kind = 'existing'; ask('code'); } }]);
    }
    if (!p.configured) {
      say("Your fleet admin hasn't set up the defaults for new products yet, so I can't plan a repo for you.\nIf you already have a repo, we can carry on as an existing project.");
      return chips([{ label: 'Use an existing repo instead', go: function () { a.kind = 'existing'; ask('code'); } }]);
    }
    say("Here's what Flow would create:\n- Repo: " + p.repo + ' (' + p.visibility + ')' + (p.template ? ', from the template ' + p.template : '') + '\n- Board: ' + p.boardDescription + '\nCreating the repo is a later step. If the repo already exists, name it now.');
    chips([{ label: 'Use an existing repo instead', go: function () { a.kind = 'existing'; sub = 'repos'; ask('code'); } }]);
    sub = 'repos';
  }

  async function checkRepos() {
    busy = true;
    chips([]);
    say('Let me check I can reach ' + a.repos[0] + '...');
    var r = await api('POST', '/portal-api/repo-check', { repo: a.repos[0] });
    busy = false;
    if (r.status !== 200) {
      say("I couldn't run the check on " + a.repos[0] + ' just now.');
      return chips([{ label: 'Check again', go: checkRepos }, { label: 'Change the repo', go: function () { ask('code'); } }]);
    }
    var b = r.body || {};
    say(b.summary || ('Checked ' + a.repos[0] + '.'));
    if (b.verdict === 'ok') {
      tick('code', true);
      return next('code');
    }
    (b.apps || []).forEach(function (app) {
      if (app.state === 'validated' || !app.installUrl) return;
      say(app.identity + ' still needs to be installed on this repo.', { links: [{ label: 'Install ' + app.identity, url: app.installUrl }] });
    });
    chips([
      { label: 'Check again', go: checkRepos },
      { label: 'Change the repo', go: function () { ask('code'); } },
      { label: 'Continue (Flow checks again at onboarding)', go: function () { tick('code', true); next('code'); } },
    ]);
  }

  handlers.people = {
    ask: function () {
      if (sub === 'pm') {
        say("Who is the product manager? Use a GitHub login or directory id.");
        if (ctx && ctx.principal) chips([{ label: ctx.principal, go: function () { a.pm = ctx.principal; finishPeople(); } }]);
        return;
      }
      say("Who is the tech lead? Use a GitHub login or directory id.");
    },
    text: function (t) {
      var v = t.trim().replace(/^@/, '');
      if (!HANDLE.test(v)) return say('I need a login or directory id, like sam or pat.lee.');
      if (sub === 'pm') { a.pm = v; return finishPeople(); }
      a.techLead = v;
      sub = 'pm';
      handlers.people.ask();
    },
  };
  function finishPeople() {
    say('Got it: tech lead ' + a.techLead + ', product manager ' + a.pm + '.');
    tick('people', true);
    next('people');
  }

  function recap() {
    step = 'recap';
    chips([]);
    saveAnswers();
    var card = el('div', 'msg flow recap');
    card.appendChild(el('div', '', "Here's everything. Check it, then save."));
    var dl = el('dl');
    [
      ['Project', a.kind === 'new' ? 'Brand-new' : 'Existing'],
      ['Name and ID', a.name + ' (' + a.scope_id + ')' + (a.purpose ? ' - ' + a.purpose : '')],
      ['Code', a.repos.join(', ')],
      ['Tech lead', a.techLead],
      ['Product manager', a.pm],
    ].forEach(function (row) {
      dl.appendChild(el('dt', '', row[0]));
      dl.appendChild(el('dd', '', row[1]));
    });
    card.appendChild(dl);
    var save = el('button', 'save', 'Save');
    save.type = 'button';
    save.addEventListener('click', doSave);
    card.appendChild(save);
    log.appendChild(card);
    scroll();
  }

  async function doSave() {
    if (busy) return;
    busy = true;
    var r = await api('POST', '/portal-api/products', {
      productId: a.scope_id,
      name: a.name,
      purpose: a.purpose || '',
      kind: a.kind,
      repos: a.repos,
      techLead: a.techLead,
      pm: a.pm,
    });
    busy = false;
    if (r.status === 201) {
      try { sessionStorage.removeItem(storeKey()); } catch (e) { /* ignore */ }
      say('Saved! ' + a.name + ' is registered.');
      chips([]);
      return;
    }
    var msg = (r.body && (r.body.errors || [r.body.message || r.body.error]).join(' ')) || "Save didn't work.";
    say(msg, { cls: 'warn' });
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    var t = input.value.trim();
    if (!t || busy || !step || step === 'recap') return;
    input.value = '';
    me(t);
    Promise.resolve(handlers[step].text(t)).catch(function () { say('Something went wrong on my side. Try that again.'); busy = false; });
  });

  (async function start() {
    var r = await api('GET', '/portal-api/setup-context');
    if (r.status !== 200) {
      say("I can't start right now: " + (r.status === 401 ? 'your sign-in has expired. Sign in again to continue.' : "the portal didn't answer. Reload the page in a moment."),
        r.status === 401 ? { links: [{ label: 'Sign in', url: '/auth/login' }] } : undefined);
      return;
    }
    ctx = r.body;
    if (who) who.textContent = ctx.principal || '';
    var saved = loadAnswers();
    say("Hi, I'm Flow and I'll be your scrum master. Let's talk about your project.");
    if (saved && saved.a) {
      a = saved.a;
      say('I still have the answers from this session.');
      if (saved.step && saved.step !== 'recap' && handlers[saved.step]) ask(saved.step, saved.sub);
      else recap();
      return;
    }
    ask('kind');
  })();
})();
