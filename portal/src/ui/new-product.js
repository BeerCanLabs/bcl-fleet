// The one page that makes a product (new-product.ts). It keeps what was typed and chosen: nothing is reloaded until the
// product is saved.
(function () {
  var form = document.getElementById('new-product');
  if (!form) return;
  var byId = function (id) { return document.getElementById(id); };
  var org = form.getAttribute('data-org'), me = form.getAttribute('data-me');
  var name = byId('name'), scope = byId('scope'), repo = byId('repo'), file = byId('prd-file'), text = byId('prd'), button = byId('create');
  var own = Boolean(scope.value), timer, asked = 0;

  function slugify(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63); }
  function kind() { var on = form.querySelector('input[name=kind]:checked'); return on ? on.value : 'new'; }
  function shortName() { return own ? slugify(scope.value) : slugify(name.value); }

  /** The repo's name follows the fleet's rule for repo names, which the portal works out. */
  function showRepo() {
    var id = shortName(), mine = ++asked;
    byId('repo-name').textContent = org + '/' + id;
    clearTimeout(timer);
    if (!id) return;
    timer = setTimeout(function () {
      fetch('/portal-api/new-product/plan?' + new URLSearchParams({ name: name.value.trim(), scope_id: id }), { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (plan) { if (mine === asked && plan.repo) byId('repo-name').textContent = plan.repo; })
        .catch(function () { /* the name made here is shown */ });
    }, 250);
  }

  function showKind() {
    var isNew = kind() === 'new';
    byId('repo-line').hidden = !isNew;
    byId('repo-field').hidden = isNew;
    if (!isNew && !own) byId('id-field').hidden = true;
  }

  function teamWords() {
    var lead = byId('tech-lead').value, pm = byId('pm').value;
    var who = function (p) { return p === me ? 'you' : p; };
    byId('team-words').textContent = lead === me && pm === me ? 'You are the tech lead and the product manager.'
      : 'Tech lead: ' + who(lead) + '. Product manager: ' + who(pm) + '.';
  }

  var FIELDS = { name: 'name', id: 'scope', kind: null, repo: 'repo', prd: 'prd', team: 'tech-lead', form: null };
  function clearErrors() { Object.keys(FIELDS).forEach(function (k) { byId(k + '-err').textContent = ''; if (FIELDS[k]) byId(FIELDS[k]).removeAttribute('aria-invalid'); }); }
  function wrong(field, message, link) {
    var el = byId(field + '-err');
    el.textContent = message;
    if (link) { var a = document.createElement('a'); a.href = link.url; a.textContent = link.label; if (link.newTab) { a.target = '_blank'; a.rel = 'noopener'; } el.appendChild(document.createTextNode(' ')); el.appendChild(a); }
    if (field === 'id') byId('id-field').hidden = false;
    if (field === 'team') { byId('team-fields').hidden = false; listPeople(); }
    var input = FIELDS[field] && byId(FIELDS[field]);
    if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); }
  }

  /** Where a refusal of the portal belongs on this page. */
  function refused(status, body) {
    var code = body.error || '', message = (body.errors || [body.message || code || 'That did not work. Try again.']).join(' ');
    if (status === 401) return wrong('form', 'Your sign-in has ended. Sign in again in a new tab, then press the button again.', { url: '/auth/login', label: 'Sign in', newTab: true });
    if (/^prd_/.test(code) || (code === 'secret_rejected' && (text.value || file.files.length))) return wrong('prd', message);
    if (code === 'team_not_factory_identity') return wrong('team', message);
    if (code === 'repo_creation_not_allowed' || code === 'new_product_not_configured') return wrong('kind', message);
    if (/product id .* already exists/.test(message)) {
      return wrong(own ? 'id' : 'name', 'There is a product "' + shortName() + '" already. Use another name.', { url: '/ui/products/' + encodeURIComponent(shortName()), label: 'Open it' });
    }
    if (/\brepo\b/i.test(message) && kind() === 'existing') return wrong('repo', message);
    if (/tech ?lead|product manager|\bpm\b/i.test(message)) return wrong('team', message);
    if (/name|product id/i.test(message)) return wrong('name', message);
    wrong('form', message);
  }

  function readFile(f) {
    return new Promise(function (done, failed) {
      var reader = new FileReader();
      reader.onload = function () { done({ name: f.name, contentBase64: String(reader.result).replace(/^[^,]*,/, '') }); };
      reader.onerror = failed;
      reader.readAsDataURL(f);
    });
  }

  function busy(on) { button.disabled = on; button.textContent = on ? 'Creating…' : 'Create product'; }

  /** On to the next place: GitHub's sign-in, the page that connects the repo, or the product. */
  function goOn(body) {
    var product = body.product || {};
    if (body.githubSignIn && body.githubStepUrl) {
      var post = document.createElement('form');
      post.method = 'post';
      post.action = body.githubStepUrl;
      var action = document.createElement('input');
      action.type = 'hidden'; action.name = 'action'; action.value = 'github';
      post.appendChild(action);
      document.body.appendChild(post);
      return post.submit();
    }
    // A question about the repo that no sign-in answers is answered in the chat.
    location.href = body.repoQuestion && !body.connectUrl ? '/ui/setup/product?repo=' + encodeURIComponent(product.productId)
      : body.githubStepUrl || body.connectUrl || '/ui/products/' + encodeURIComponent(product.productId);
  }

  async function create() {
    clearErrors();
    var existing = kind() === 'existing', full = repo.value.trim();
    if (!name.value.trim()) return wrong('name', 'Give the product a name.');
    if (!shortName()) return wrong(own ? 'id' : 'name', 'Use at least one letter or digit.');
    if (existing && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(full)) return wrong('repo', 'Write the repo as owner/name, like acme/widget-shop.');
    var chosen = file.files[0];
    if (chosen && text.value.trim()) return wrong('prd', 'Use the file or the typed text, not both.');
    if (chosen && chosen.size > 10 * 1024 * 1024) return wrong('prd', 'The file is larger than 10 MB.');
    var input = { name: name.value.trim(), kind: kind(), techLead: byId('tech-lead').value, pm: byId('pm').value };
    if (existing) input.repos = [full];
    if (!existing || own) input.productId = shortName();
    busy(true);
    try {
      if (chosen) input.file = await readFile(chosen);
      else if (text.value.trim()) input.prd = text.value;
      var res = await fetch('/portal-api/products', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      var body = await res.json().catch(function () { return {}; });
      if (res.status === 201) return goOn(body);
      busy(false);
      refused(res.status, body);
    } catch (e) {
      busy(false);
      wrong('form', 'The portal did not answer. Nothing you typed is lost. Try again.');
    }
  }

  name.addEventListener('input', showRepo);
  scope.addEventListener('input', function () { own = Boolean(scope.value); showRepo(); });
  byId('change-id').addEventListener('click', function () {
    byId('id-field').hidden = false;
    if (!scope.value) scope.value = slugify(name.value);
    own = Boolean(scope.value);
    scope.focus();
  });
  form.querySelectorAll('input[name=kind]').forEach(function (r) { r.addEventListener('change', showKind); });
  /** The people who can be picked are the ones the portal offers: they have signed in to it. */
  var listed = false;
  function listPeople() {
    if (listed) return;
    listed = true;
    fetch('/portal-api/guided-setup', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(r); })
      .then(function (ctx) {
        ((ctx.choices && ctx.choices.people) || []).filter(function (p) { return p !== me; }).forEach(function (p) {
          [byId('tech-lead'), byId('pm')].forEach(function (select) { var o = document.createElement('option'); o.value = o.textContent = p; select.appendChild(o); });
        });
      })
      .catch(function () { listed = false; byId('team-err').textContent = 'The list of people could not be read. Press "Change" again.'; });
  }
  byId('change-team').addEventListener('click', function () { byId('team-err').textContent = ''; byId('team-fields').hidden = false; listPeople(); byId('tech-lead').focus(); });
  byId('tech-lead').addEventListener('change', teamWords);
  byId('pm').addEventListener('change', teamWords);
  form.addEventListener('submit', function (ev) { ev.preventDefault(); if (!button.disabled) create(); });
  // Back from GitHub the browser shows the page as it was left.
  window.addEventListener('pageshow', function (ev) { if (ev.persisted) busy(false); });
  showKind();
  showRepo();
  teamWords();
})();
