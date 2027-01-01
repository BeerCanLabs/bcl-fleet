// Who may create product repos, and what happens when a new product's repo already exists (docs/guided-setup.md, "Who
// may create product repos" and "When a new product's repo already exists"). The real portal, with a fake factory. Flo
// is played by her real onboard-product tools, given exactly what the wake holds, against a GitHub kept in this file.
import { wokenWith } from './helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessLayerError } from '../../access/errors.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryAdminSettingsStore, FileAdminSettingsStore } from '../src/admin/store.ts';
import { AGENT_HEADER, AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { FileProductRegistry, InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { runLimits } from '../src/fleet/run-watch.ts';
import { parse } from 'yaml';
import { MemorySessionStore } from '../src/session.ts';
import { buildSdlcYaml } from '../src/setup/sdlc-yaml.ts';
import { LOOKS, boardConsent, dueLook, nextLook } from '../src/setup/board-looks.ts';
import { FactoryFlowRunner } from '../src/setup/factory-flow.ts';
import { LocalFlowRunner } from '../src/setup/flow-run.ts';
import { CODE_LIFETIME_MS, RepoOwnership, repoQuestion } from '../src/setup/repo-ownership.ts';

const SKILL = fileURLToPath(new URL('../../skills/onboard-product', import.meta.url));
const ANY = 'any-product-team', ADMINS = 'fleet-admins';
const FLEET = {
  company_name: 'Acme', cloud: { target: 'aws', region: 'us-east-1', environment: '' },
  new_product: { github_org: 'acme', backlog_tool: 'github' }, draft: { answer: 'already-adopted', drafting_table: 'acme/table' },
};

/** Flo's part: runs her tools in order with the wake's values, as the skill says, and answers with their results. */
const FLO = `
import json, sys
sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import onboard_product as skill
skill.RETRY_DELAYS = ()
given = json.loads(sys.stdin.read())
hub, wake = given["hub"], given["wake"]
def request(method, path, body=None, org=None):
    hub["calls"].append([method, path])
    if hub.get("down"):
        raise skill.GitHubError("github_unreachable", 0, "down")
    if path == "/graphql":
        q, v = body["query"], body["variables"]
        if "issues(first" in q:
            return 200, {"data": {"repository": {"issues": {"nodes": hub["issues"].get(v["o"] + "/" + v["n"], []), "pageInfo": {}}}}}
        if q.startswith("query($o:String!,$n:String!){repository"):
            return 200, {"data": {"repository": {"id": "R", "projectsV2": {"nodes": [{"id": "P", "number": 7, "title": t, "url": "https://github.com/orgs/acme/projects/7", "items": {"totalCount": 0}} for t in hub["boards"]]}}}}
        if q == skill.WHOAMI:
            return 200, {"data": {"viewer": {"login": "acme-flow[bot]"}}}
        if "organization(login:$l){id}" in q:
            return 200, {"data": {"organization": {"id": "O"}}}
        if "createProjectV2" in q:
            if hub.get("noBoards"):
                return 403, {}
            hub["boards"].append(v["t"])
            return 200, {"data": {"createProjectV2": {"projectV2": {"id": "P", "number": 7, "url": "https://github.com/orgs/acme/projects/7", "title": v["t"]}}}}
        if "projectV2(number:" in q:
            return 200, {"data": {"organization": {"projectV2": {"id": "P", "url": f"https://github.com/orgs/{v['l']}/projects/{v['n']}"}}}}
        if "field(name" in q:
            return 200, {"data": {"node": {"field": {"id": "F", "options": []}}}}
        return 200, {"data": {"updateProjectV2Field": {"projectV2Field": {"id": "F"}}}}
    if method == "POST" and path == "/orgs/acme/repos":
        full = "acme/" + body["name"]
        if full in hub["repos"]:
            return 422, {"message": "Repository creation failed.", "errors": [{"message": "name already exists on this account"}]}
        hub["repos"][full] = {"full_name": full, "default_branch": "main", "visibility": "private", "topics": []}
        return 201, hub["repos"][full]
    parts = path.split("?")[0].split("/")
    full, rest = "/".join(parts[2:4]), "/".join(parts[4:])
    repo = hub["repos"].get(full)
    if not repo:
        return 404, {}
    if not rest:
        return 200, repo
    if rest == "topics":
        repo["topics"] = body["names"]
        return 200, body
    if rest.startswith("collaborators/"):
        return 200, {"permission": hub["admins"].get(full) == parts[5] and "admin" or (parts[5].startswith("reader") and "read" or "write")}
    if rest == "rulesets":
        repo["rules"] = body["rules"]
        return 201, {}
    if rest.startswith("rules/"):
        return 200, repo.get("rules", [])
    if rest.startswith("branches/"):
        return (404, {}) if "fleet%2F" in rest and full + "@" + rest[9:].replace("%2F", "/") not in hub["offered"] else (200, {"commit": {"sha": "c"}})
    if rest == "git/refs":
        hub["offered"].append(full + "@" + body["ref"][11:])
        return 201, {}
    if rest == "pulls":
        have = hub["pulls"].setdefault(full, [])
        if method == "GET":
            return 200, [p for p in have if path.endswith(skill.urllib.parse.quote(p["head"], safe=""))]
        have.append({"state": "open", "user": {"type": "Bot", "login": "acme-flow[bot]"}, "head": body["head"], "html_url": f"https://github.com/{full}/pull/{9 + len(have)}"})
        return 201, have[-1]
    if rest == "commits/" + "d" * 40:
        return 200, {"parents": [{"sha": "c" * 40}], "files": [{"filename": "sdlc.yaml", "status": "added", "patch": _patch(hub["offeredSdlc"])}]}
    if rest.startswith("pulls/"):
        pull = hub["pulls"][full][int(parts[5]) - 9]
        if rest.endswith("/merge"):
            hub["sdlc"][full] = hub["offeredSdlc"]
            pull["state"] = "closed"
            return 200, {"merged": True, "sha": "e" * 40}
        return 200, {"state": pull["state"], "mergeable_state": "blocked" if hub.get("protected") else "clean", "commits": 1, "user": {"type": "Bot", "login": "acme-flow[bot]"}, "created_at": "2020-01-01T00:00:00Z",
                     "head": {"ref": pull["head"], "sha": "d" * 40, "repo": {"full_name": full}}, "base": {"ref": "main"}}
    if rest.endswith("/check-runs"):
        return 200, {"total_count": 0, "check_runs": []}
    if rest.endswith("/status"):
        return 200, {"statuses": []}
    if rest == "contents/sdlc.yaml" and method == "GET" and ("ref=fleet" in path or "ref=" + "d" * 40 in path) and hub.get("offeredSdlc"):
        return 200, {"sha": "b", "content": skill.base64.b64encode(hub["offeredSdlc"].encode()).decode()}
    if rest == "contents/sdlc.yaml" and method == "GET" and "ref=main" in path and full in hub["sdlc"]:
        return 200, {"sha": "b", "content": skill.base64.b64encode(hub["sdlc"][full].encode()).decode()}
    if rest == "contents/sdlc.yaml" and method == "PUT" and body["branch"] != repo["default_branch"]:
        hub["offeredSdlc"] = skill.base64.b64decode(body["content"]).decode()
        return 201, {}
    if rest == "commits":
        return 200, [{"sha": "f" * 40}]
    if "/workflows/fleet-" in rest and method == "PUT" and body["branch"] != repo["default_branch"]:
        return 201, {}
    if rest.startswith("contents/") and method == "PUT":
        hub["files"][full + "/" + rest[9:]] = skill.base64.b64decode(body["content"]).decode()
        return 201, {"commit": {"sha": "0123456789abcdef0123456789abcdef01234567"}, "content": {"sha": "b"}}
    return 404, {}
def _patch(text):
    lines = text.rstrip("\\n").split("\\n")
    return f"@@ -0,0 +1,{len(lines)} @@\\n" + "\\n".join("+" + line for line in lines)
skill._request = request
call = {t["name"]: (lambda h: lambda **a: json.loads(h(a, {})))(t["handler"]) for t in skill.tools()}
def onboard():
    said = answer()
    if wake.get("fleetWorkflows") and "stopped" not in said:
        said["jobs"] = call["add_fleet_workflows"](**wake["fleetWorkflows"])["jobs"]
    if wake.get("boardSetup") and "stopped" not in said:
        said["boardSetup"] = call["find_or_make_board"](**wake["boardSetup"])["boardSetup"]
    return said
def answer():
    o = wake.get("onboarding")
    if not o and wake.get("repoAccess"):
        a = wake["repoAccess"]
        r = call["check_repo_access"](repo=a["repo"], ownership=a["ownership"])
        if not r["ok"]:
            return {"repo": a["repo"], "stopped": r["error"]}
        b = wake.get("branchProtection")
        if not b:
            look = {"branches": call["check_default_branches"](repos=wake["branchCheck"]["repos"])["branches"]} if wake.get("branchCheck") else {}
            return {"repo": a["repo"], **look, "ownership": r["ownership"]}
        p = call["protect_default_branch"](repo=b["repo"], confirmed_by=b["confirmedBy"], ownership=b["ownership"])
        return {"repo": a["repo"], "branchProtected": p["ok"] and p["protection"]["protected"], "ownership": r["ownership"]}
    if not o:
        if wake.get("branchCheck"):
            return {"branches": call["check_default_branches"](repos=wake["branchCheck"]["repos"])["branches"]}
        b = wake.get("branchProtection")
        if not b:
            return {"repo": "none/none"}
        r = call["protect_default_branch"](repo=b["repo"], confirmed_by=b["confirmedBy"], ownership=b.get("ownership"))
        return {"repo": b["repo"], "branchProtected": r["protection"]["protected"], "ownership": r["ownership"]} if r["ok"] else {"repo": b["repo"], "stopped": r["error"]}
    own = {k: o[k] for k in ("mark", "ownership") if k in o}
    r = call["create_product_repo"](org=o["org"], name=o["repoName"], visibility=o["visibility"], description=o["description"], base_branch=o["baseBranch"], **own)
    if not r["ok"]:
        return {"repo": o["repo"], "stopped": r["error"]}
    repo = r["repo"]["fullName"]
    b = call["create_linked_board"](org=o["org"], repo=repo, title=o["boardTitle"], columns=o["boardColumns"], **own)
    if not b["ok"]:
        return {"repo": repo, "stopped": b["error"], "ownership": r["ownership"]}
    c = call["commit_sdlc_yaml"](repo=repo, branch=o["baseBranch"], content=o["sdlcYaml"], message=o["commitMessage"], board=b["board"]["board"], protect_existing=o.get("protectExisting", False), **own)
    return {"repo": repo, "repoExisted": r["existed"], "board": b["board"]["board"], "boardUrl": b["board"]["url"], "sdlcCommit": c["commit"], "branchProtected": c["protection"]["protected"], "jobs": c.get("jobs"), "ownership": r["ownership"]}
print(json.dumps({"hub": hub, "onboarding": onboard()}))
`;

type Who = 'pat' | 'lee' | 'boss' | 'outsider' | 'agent';
interface Hub {
  repos: Record<string, Record<string, unknown>>; issues: Record<string, unknown[]>; admins: Record<string, string>;
  files: Record<string, string>; boards: string[]; calls: string[][]; offered: string[]; pulls: Record<string, unknown[]>; /** sdlc.yaml on the default branch of a repo that was there before. */ sdlc: Record<string, string>; offeredSdlc?: string; down?: boolean; noBoards?: boolean; /** The branch asks for a person's approval. */ protected?: boolean;
}

/** `hook`: the portal checks runs and may wake Flo by her webhook, `hook: false`: it checks them and may not. */
async function world(who?: string, registry = new InMemoryProductRegistry(), { hook, token = true }: { hook?: boolean; /** The portal can read runs when nobody is signed in. */ token?: boolean } = {}) {
  let now = Date.now();
  const hub: Hub = { repos: {}, issues: {}, admins: {}, files: {}, boards: [], calls: [], offered: [], pulls: {}, sdlc: {} };
  const wakes: Array<Record<string, any>> = [];
  const runs = new Map<string, Record<string, unknown>>();
  /** What Flo answers; a test may play a Flo who makes something up. */
  const flo = { answer: undefined as ((wake: Record<string, any>) => unknown) | undefined, working: false, silent: false };
  const hooked: string[] = [];
  const factory = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (path === '/api/v1/whoami') return reply(200, { actor: String(new Headers(init?.headers).get('authorization')).replace('Bearer tok-', 'user:') });
    const byHook = path === '/api/v1/hooks/acme-flow';
    if (byHook) hooked.push(new Headers(init!.headers).get('x-github-delivery')!);
    if (path.endsWith('/wake') || byHook) {
      const sent = JSON.parse(String(init!.body)) as Record<string, any>;
      const wake = wokenWith((byHook ? sent : sent.input) as any);
      wakes.push(wake);
      if (flo.silent) return reply(504, {});
      const runId = `run-${wakes.length}`;
      if (flo.working) { runs.set(runId, { runId, state: 'WORKING' }); return reply(202, { runId, state: 'STARTING' }); }
      let onboarding = flo.answer?.(wake);
      if (!onboarding) {
        const out = JSON.parse(execFileSync('python3', ['-c', FLO, SKILL], { input: JSON.stringify({ hub, wake }), encoding: 'utf8' })) as { hub: Hub; onboarding: unknown };
        Object.assign(hub, out.hub);
        onboarding = out.onboarding;
      }
      runs.set(runId, { runId, state: 'DONE', result: 'Done.\n```json\n' + JSON.stringify({ onboarding }) + '\n```' });
      return reply(202, { runId, state: 'STARTING' });
    }
    const run = runs.get(path.split('/').pop()!);
    return run ? reply(200, run) : reply(404, {});
  }) as typeof fetch;

  const sessions = new MemorySessionStore();
  const settings = new InMemoryAdminSettingsStore();
  await settings.put({ ...FLEET, ...(who ? { repo_creation: { who } } : {}) }, 'user:boss');
  const ownership = new RepoOwnership({ now: () => now });
  const flowRunner = new FactoryFlowRunner({ factoryUrl: 'http://factory.test', flowAgentId: 'acme-flow', registry, sessions, fetch: factory, findInstalled: false, ownership, ...(hook === undefined ? {} : { now: () => now, serviceToken: () => (token ? 'service' : undefined) }) });
  const people = Object.fromEntries((['pat', 'lee', 'boss', 'outsider'] as const).map((p) =>
    [p, sessions.create(`user:${p}`, { accessToken: `tok-${p}`, clientId: 'c', tokenEndpoint: 'http://factory.test/token', resource: 'http://factory.test/api' }).id]));
  const TOKEN = 'cody-test-credential-0123456789abcdef';
  let check: (() => void) | undefined;
  const dataDir = mkdtempSync(join(tmpdir(), 'boards-'));
  if (hook) writeFileSync(join(dataDir, 'flow-hook.json'), JSON.stringify({ agent: 'acme-flow', secret: 's'.repeat(64), stored: true }));
  const watch = hook === undefined ? {} : { factoryUrl: 'http://factory.test', fetch: factory, lostWorkDir: dataDir, runChecks: {
    intervalMs: 90_000, limits: runLimits(undefined), serviceToken: () => (token ? 'service' : undefined), clock: { now: () => now, after: (_ms: number, job: () => void) => { check = job; return () => {}; } } } };
  const server = createPortal({
    ...watch, registry, configs: new InMemoryConfigStore(), adminSettings: settings, sessions, apps: [], inspector: unconfiguredInspector, actor: () => 'tester',
    flowRunner, repoOwnership: ownership, isAdmin: (req) => (req.headers.cookie ?? '').includes(people.boss!), agentCredentials: new AgentCredentials(`cody=${TOKEN}`),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { SESSION_COOKIE } = await import('../src/session.ts');
  const call = async (as: Who, method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method, headers: { ...(as === 'agent' ? { [AGENT_HEADER]: TOKEN } : { cookie: `${SESSION_COOKIE}=${people[as]}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    return { status: res.status, body: json, text };
  };
  const save = (as: Who, more: object = {}) => call(as, 'POST', '/portal-api/products', { name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:lee', pm: 'user:pat', ...more });
  const say = (as: Who, body: object, id = 'widget-shop') => call(as, 'POST', `/portal-api/products/${id}/repo`, body);
  const look = async (id = 'widget-shop') => (await call('pat', 'GET', `/portal-api/products/${id}`)).body as { product: Product; flowRun: any; repoQuestion: any };
  /** The repo is there before the fleet comes to it. */
  const theirs = (full = 'acme/widget-shop', admin = 'octo-admin') => { hub.repos[full] = { full_name: full, default_branch: 'main', visibility: 'private', topics: ['web'] }; hub.admins[full] = admin; if (full !== 'acme/widget-shop') hub.sdlc[full] = 'backlog:\n  project: acme/projects/3\n'; };
  const post = (code: string, login = 'octo-admin', full = 'acme/widget-shop') => {
    (hub.issues[full] ??= []).unshift({ number: 5, body: `Ours. ${code}`, createdAt: new Date(now + 1000).toISOString(), lastEditedAt: null, author: { __typename: 'User', login } });
  };
  /** Changes made on GitHub to a repo, from the calls Flo's tools made. */
  const changes = () => hub.calls.filter(([m, p]) => m !== 'GET' && p !== '/graphql' && p !== '/orgs/acme/repos');
  /** The portal's next regular round, to its end. */
  const round = async () => { const job = check!; check = undefined; job(); while (!check) await new Promise((r) => setTimeout(r, 5)); };
  return { hooked, round, hub, wakes, flo, runs, registry, settings, ownership, call, save, say, look, theirs, post, changes, later: (ms: number) => { now += ms; }, close: () => server.close() };
}
type World = Awaited<ReturnType<typeof world>>;
const cases = (name: string, who: string | undefined, body: (w: World) => Promise<void>) =>
  test(name, async () => { const w = await world(who); try { await body(w); } finally { w.close(); } });

/** A new product whose planned repo is already someone's: Flo stopped. */
async function blocked(w: World) {
  w.theirs();
  assert.equal((await w.save('pat')).status, 201);
  const seen = await w.look();
  assert.deepEqual(seen.repoQuestion, { kind: 'exists', repo: 'acme/widget-shop' });
  return seen;
}
const codeFor = async (w: World, as: Who = 'pat', id?: string): Promise<string> => { const r = await w.say(as, { action: 'code' }, id); assert.ok(r.body?.proof, r.text); return r.body.proof.code; };

// ---- who may create product repos

for (const [who, member, said] of [
  [ANY, 201, null],
  [ADMINS, 403, /^Your company lets only fleet admins create product repos .*Ask a fleet admin/],
  [undefined, 403, /^Your company has not said yet who may create product repos.*A fleet admin answers that question in fleet setup/],
] as const) {
  cases(`the company's answer is ${who ?? 'not given'}: a product team ${member === 201 ? 'may' : 'may not'} have a repo created or protected, a fleet admin may, an agent may not`, who, async (w) => {
    const existing = { name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'] };
    const one = await w.save('pat');
    const two = await w.save('pat', { ...existing, protectBranch: true });
    for (const r of [one, two]) {
      assert.equal(r.status, member, r.text);
      if (said) { assert.equal(r.body.error, 'repo_creation_not_allowed'); assert.match(r.body.errors[0], said); }
    }
    if (said) {
      assert.deepEqual([await w.registry.list(), w.wakes.length], [[], 0], 'nothing is saved and Flo is not woken');
      // An existing repo that nobody asks to protect is saved, whatever the answer; whose it is is asked next.
      assert.equal((await w.save('pat', existing)).status, 201);
      const ctx = (await w.call('pat', 'GET', '/portal-api/guided-setup')).body;
      assert.equal(ctx.repoCreation.allowed, false);
      assert.match(ctx.repoCreation.message, said);
    }
    const admin = await w.save('boss', { name: 'Admin Shop', techLead: 'user:boss', pm: 'user:boss' });
    assert.equal(admin.status, 201, admin.text);
    assert.equal((await w.registry.get('admin-shop'))!.flowRun?.state, 'running');
    for (const [method, path] of [['POST', '/portal-api/products'], ['POST', '/portal-api/products/admin-shop/repo']] as const) {
      assert.equal((await w.call('agent', method, path, { name: 'Agent Shop', kind: 'new', action: 'retry' })).status, 403);
    }
  });
}

cases('the answer is asked again when Flo is started again, so a changed answer holds at once', ANY, async (w) => {
  await blocked(w);
  await w.settings.put({ repo_creation: { who: ADMINS } }, 'user:boss');
  const before = w.wakes.length;
  for (const body of [{ action: 'code' }, { action: 'check' }, { action: 'rename', repoName: 'other' }, { action: 'retry' }]) {
    const r = await w.say('pat', body);
    assert.deepEqual([r.status, r.body.error], [403, 'repo_creation_not_allowed'], JSON.stringify(body));
  }
  assert.equal(w.wakes.length, before);
  assert.equal((await w.registry.get('widget-shop'))!.repoName, undefined);
});

test('the portal records who answered and when; the request cannot say it, and an unchanged answer keeps its record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'answers-'));
  for (const store of [new InMemoryAdminSettingsStore(), new FileAdminSettingsStore(dir)]) {
    assert.deepEqual((await store.get()).repo_creation, { who: '', answered_by: '', answered_at: '' });
    const first = (await store.put({ ...FLEET, repo_creation: { who: ANY, answered_by: 'user:someone', answered_at: '2001-01-01' } }, 'user:boss')).repo_creation;
    assert.deepEqual([first.who, first.answered_by], [ANY, 'user:boss']);
    assert.ok(Date.parse(first.answered_at) > Date.parse('2026-01-01'));
    assert.deepEqual((await store.put({ ...FLEET, repo_creation: { who: ANY } }, 'user:other')).repo_creation, first);
    assert.deepEqual((await store.put(FLEET, 'user:other')).repo_creation, first, 'left out: kept');
    assert.equal((await store.put({ ...FLEET, repo_creation: { who: ADMINS } }, 'user:other')).repo_creation.answered_by, 'user:other');
    await assert.rejects(store.put({ repo_creation: { who: 'everyone' } }, 'user:boss'), /must be any-product-team or fleet-admins/);
    await assert.rejects(store.put({ repo_creation: ANY }, 'user:boss'), /must be an object/);
  }
});

cases('only a fleet admin changes the answer', ANY, async (w) => {
  assert.equal((await w.call('pat', 'PUT', '/portal-api/fleet-settings', { ...FLEET, repo_creation: { who: ADMINS } })).status, 403);
  const r = await w.call('boss', 'PUT', '/portal-api/fleet-settings', { ...FLEET, repo_creation: { who: ADMINS } });
  assert.deepEqual([r.status, r.body.settings.repo_creation.who, r.body.settings.repo_creation.answered_by], [200, ADMINS, 'user:boss']);
});

// ---- a new product's repo already exists

cases('Flo stops before changing anything in a repo that is already there, and nothing about it is told', ANY, async (w) => {
  const seen = await blocked(w);
  assert.deepEqual([w.changes(), w.hub.boards, seen.product.repos], [[], [], []]);
  assert.equal(seen.flowRun.state, 'failed');
  assert.match(seen.flowRun.failure, /^A repo named acme\/widget-shop already exists, and Flo did not make it for Widget Shop, so nothing in it was changed\./);
  assert.doesNotMatch(JSON.stringify(seen), /octo-admin|"web"|visibility/);
  const page = (await w.call('pat', 'GET', '/ui/products/widget-shop')).text;
  assert.match(page, /already exists, so Flo stopped.*href="\/ui\/setup\/product\?repo=widget-shop"/);
  assert.equal((await w.say('outsider', { action: 'code' })).status, 404);
});

cases('the code an admin of the repo posts there proves it once; protection still takes its own yes', ANY, async (w) => {
  for (const protect of [false, true]) {
    const id = protect ? 'second-shop' : 'widget-shop', repo = `acme/${id}`;
    w.theirs(repo);
    delete w.hub.sdlc[repo];
    await w.save('pat', { name: protect ? 'Second Shop' : 'Widget Shop' });
    await w.look(id);
    const code = await codeFor(w, 'pat', id);
    assert.match(code, new RegExp(`^fleet-owner-${id}-[0-9a-f]{32}$`));
    w.post(code, 'octo-admin', repo);
    assert.equal((await w.say('pat', { action: 'check', protectBranch: protect }, id)).status, 200);
    const wake = w.wakes.at(-1)!;
    assert.doesNotMatch(JSON.stringify(wake), new RegExp(code), 'Flo is given the hash, never the code');
    assert.equal(wake.onboarding.protectExisting, protect);
    const { product, flowRun, repoQuestion } = await w.look(id);
    assert.equal(flowRun.state, 'succeeded', flowRun.failure);
    assert.equal(repoQuestion, null);
    assert.deepEqual([product.repos, product.board], [[repo], 'acme/projects/7']);
    assert.deepEqual([product.repoOwnership!.repo, product.repoOwnership!.provenBy, product.repoOwnership!.githubLogin, product.repoOwnership!.issue], [repo, 'user:pat', 'octo-admin', 5]);
    assert.ok(Date.parse(product.repoOwnership!.provenAt));
    assert.equal(product.branchProtected, protect);
    assert.equal(Boolean(w.hub.repos[repo]!.rules), protect);
    assert.deepEqual(w.hub.repos[repo]!.topics, ['web'], 'the repo is not marked as one Flo made');
    assert.ok(!Object.keys(w.hub.files).some((f) => f.startsWith(repo) && f.includes('workflows')));
    assert.doesNotMatch(JSON.stringify(product), new RegExp(code), 'the used code is not kept');
    // Once only.
    assert.equal(w.ownership.accept(id, repo, 'user:pat', { login: 'octo-admin', issue: 5, code }), null);
  }
});

cases('a wrong code, a copy by someone without admin permission, and GitHub being down all leave the repo unproven', ANY, async (w) => {
  await blocked(w);
  const code = await codeFor(w);
  const attempts: Array<[string, () => void]> = [
    ['nothing posted', () => {}],
    ['another code', () => w.post(code.slice(0, -4) + '0000')],
    ['posted by someone who may only write', () => w.post(code, 'a-writer')],
    ['GitHub is down', () => { w.post(code); w.hub.down = true; }],
  ];
  for (const [name, prepare] of attempts) {
    prepare();
    assert.equal((await w.say('pat', { action: 'check', protectBranch: true })).status, 200, name);
    const { product, flowRun, repoQuestion } = await w.look();
    // With GitHub down Flo cannot even try to create the repo, so she stops there; nothing is proven either way.
    if (!w.hub.down) assert.deepEqual(repoQuestion, { kind: 'not-proven', repo: 'acme/widget-shop' }, name);
    assert.equal(flowRun.state, 'failed', name);
    assert.deepEqual([product.repos, product.repoOwnership, w.changes()], [[], undefined, []], name);
    assert.doesNotMatch(JSON.stringify(flowRun), /octo-admin|a-writer/, name);
  }
  // The code still counts when GitHub is back.
  w.hub.down = false;
  await w.say('pat', { action: 'retry' });
  await w.look();
  assert.equal((await w.say('pat', { action: 'check' })).status, 200);
  assert.equal((await w.look()).flowRun.state, 'succeeded');
});

cases('a code counts only for its own product, repo and person, and only in time', ANY, async (w) => {
  await blocked(w);
  w.theirs('acme/second-shop');
  await w.save('pat', { name: 'Second Shop' });
  await w.look('second-shop');
  const wakes = w.wakes.length;
  // For another product and repo.
  await codeFor(w, 'pat', 'second-shop');
  const none = await w.say('pat', { action: 'check' });
  assert.deepEqual([none.status, none.body.error], [409, 'code_needed']);
  const other = w.ownership.issue('second-shop', 'acme/widget-shop', 'user:pat').code;
  const mine = await codeFor(w);
  assert.equal(w.ownership.accept('widget-shop', 'acme/widget-shop', 'user:pat', { login: 'x', issue: 1, code: other }), null);
  assert.equal(w.ownership.accept('widget-shop', 'acme/other', 'user:pat', { login: 'x', issue: 1, code: mine }), null);
  // For another person on the same team.
  assert.equal((await w.say('lee', { action: 'check' })).body.error, 'code_needed');
  assert.equal(w.ownership.accept('widget-shop', 'acme/widget-shop', 'user:lee', { login: 'x', issue: 1, code: mine }), null);
  // Expired.
  w.later(CODE_LIFETIME_MS + 1);
  assert.equal((await w.say('pat', { action: 'check' })).body.error, 'code_needed');
  assert.equal(w.wakes.length, wakes, 'Flo is not woken for any of these');
  // A new code replaces the earlier one.
  const again = await codeFor(w);
  await codeFor(w);
  w.post(again);
  await w.say('pat', { action: 'check' });
  assert.equal((await w.look()).repoQuestion.kind, 'not-proven');
});

cases('a Flo who only says that it is proven, or that she used the repo, is not believed', ANY, async (w) => {
  await blocked(w);
  await codeFor(w);
  const done = { repo: 'acme/widget-shop', repoExisted: true, board: 'acme/projects/7', sdlcCommit: '0123456789abcdef', branchProtected: true };
  for (const ownership of [undefined, { proven: true, login: 'octo-admin', issue: 5, code: 'fleet-owner-widget-shop-' + '0'.repeat(32) }, { proven: true }]) {
    w.flo.answer = () => ({ ...done, ownership });
    await w.say('pat', { action: 'check' });
    const { product, repoQuestion } = await w.look();
    assert.deepEqual([product.repos, product.board, product.repoOwnership, repoQuestion.kind], [[], undefined, undefined, 'not-proven']);
  }
  // Once the repo is the product's, no code can be asked for any more, so none is spoken of.
  await w.registry.claimRepo('widget-shop', 'acme/widget-shop');
  await w.say('pat', { action: 'retry' });
  const { flowRun } = await w.look();
  assert.deepEqual([flowRun.state, (await w.say('pat', { action: 'code' })).status], ['failed', 409]);
  assert.match(flowRun.failure, /nothing in it was changed\. Start Flo again; each step is safe to repeat\.$/);
  assert.equal((await w.say('pat', { action: 'retry' })).status, 200);
});

cases('another repo name changes the repo everywhere and the product nowhere', ANY, async (w) => {
  const before = (await blocked(w)).product;
  for (const bad of ['', 'two words', 'acme/x', '..', 'shop.git', 'x'.repeat(101), 7]) {
    assert.deepEqual((await w.say('pat', { action: 'rename', repoName: bad })).body.error, 'repo_name_invalid', String(bad));
  }
  // The new name is taken too: Flo stops again, and nothing changes there either.
  w.theirs('acme/widget-app');
  await w.say('pat', { action: 'rename', repoName: 'widget-app' });
  assert.deepEqual((await w.look()).repoQuestion, { kind: 'exists', repo: 'acme/widget-app' });
  assert.deepEqual(w.changes(), []);
  assert.equal((await w.say('pat', { action: 'rename', repoName: 'Widget.App_2' })).status, 200);
  const wake = w.wakes.at(-1)!;
  assert.deepEqual([wake.onboarding.repoName, wake.onboarding.repo, wake.onboarding.boardTitle, wake.onboarding.ownership], ['Widget.App_2', 'acme/Widget.App_2', 'Widget Shop', undefined]);
  assert.match(wake.onboarding.sdlcYaml, /repo: "?acme\/Widget\.App_2/);
  assert.match(wake.onboarding.sdlcYaml, /scope_id: "?widget-shop/);
  const { product, flowRun } = await w.look();
  assert.equal(flowRun.state, 'succeeded', flowRun.failure);
  assert.deepEqual([product.repos, product.repoName], [['acme/Widget.App_2'], 'Widget.App_2']);
  assert.deepEqual([product.productId, product.name, product.team], [before.productId, before.name, before.team]);
  assert.match(w.hub.files['acme/Widget.App_2/sdlc.yaml']!, /acme\/Widget\.App_2/);
  assert.equal((await w.say('pat', { action: 'rename', repoName: 'third' })).status, 409, 'a product that has its repo keeps it');
});

cases('a repo Flo made for this product in an attempt that did not finish is still hers on the next', ANY, async (w) => {
  w.hub.noBoards = true;
  await w.save('pat');
  let seen = await w.look();
  assert.deepEqual([seen.flowRun.state, seen.repoQuestion], ['failed', null]);
  assert.ok(w.hub.repos['acme/widget-shop'], 'the repo was made');
  w.hub.noBoards = false;
  assert.equal((await w.say('pat', { action: 'retry' })).status, 200);
  seen = await w.look();
  assert.equal(seen.flowRun.state, 'succeeded', seen.flowRun.failure);
  assert.deepEqual([seen.product.repos, seen.product.branchProtected, seen.product.repoOwnership], [['acme/widget-shop'], true, undefined]);
  // The mark is not given away: with it someone could pass a repo off as one Flo made.
  const mark = w.ownership.mark('widget-shop');
  assert.ok((w.hub.repos['acme/widget-shop']!.topics as string[]).includes(`fleet-made-${mark}`));
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(mark));
  assert.notEqual(w.ownership.mark('second-shop'), mark);
});

cases('a repo another product has stays refused, whatever is proven', ANY, async (w) => {
  await w.registry.register({ name: 'First Shop', kind: 'existing', repos: ['Acme/Widget-Shop'], techLead: 'user:zoe', pm: 'user:zoe' });
  w.theirs();
  await w.save('pat');
  assert.equal(w.wakes.length, 0, 'Flo is not woken');
  const seen = await w.look();
  assert.deepEqual(seen.repoQuestion, { kind: 'claimed', repo: 'acme/widget-shop' });
  assert.doesNotMatch(JSON.stringify(seen), /first-shop|First Shop|zoe/);
  w.post(w.ownership.issue('widget-shop', 'acme/widget-shop', 'user:pat').code);
  for (const body of [{ action: 'code' }, { action: 'check' }, { action: 'rename', repoName: 'widget-shop' }]) {
    assert.equal((await w.say('pat', body)).body.error, 'repo_claimed', JSON.stringify(body));
  }
  assert.equal(w.wakes.length, 0);
  // Another product claims the repo while the team is still proving it.
  await w.say('pat', { action: 'rename', repoName: 'free-shop' });
  assert.equal((await w.look()).flowRun.state, 'succeeded');
});

cases('while Flo is working nothing is decided again', ANY, async (w) => {
  w.flo.working = true;
  await w.save('pat');
  for (const body of [{ action: 'rename', repoName: 'x' }, { action: 'retry' }]) assert.equal((await w.say('pat', body)).body.error, 'flow_running');
  assert.equal((await w.say('pat', { action: 'code' })).body.error, 'nothing_to_decide');
  assert.equal((await w.say('pat', { action: 'something' })).status, 400, 'an action that does not exist is that, whatever Flo is doing');
  assert.equal(w.wakes.length, 1);
});

// ---- protecting an existing product's repo

cases('a look that finds approval rules does not drop a yes to the full protection', ANY, async (w) => {
  w.theirs('acme/half-shop');
  w.hub.repos['acme/half-shop']!.rules = [{ type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } }];
  await w.save('boss', { name: 'Half Shop', kind: 'existing', repos: ['acme/half-shop'], pm: 'user:boss', techLead: 'user:pat', protectBranch: true });
  // Someone who may only write registers the repo; the yes still waits for an admin.
  w.post(await codeFor(w, 'pat', 'half-shop'), 'a-writer', 'acme/half-shop');
  await w.say('pat', { action: 'check' }, 'half-shop');
  await w.look('half-shop');
  // As after a go on a map, where she looks at every repo of the product.
  await w.registry.recordBranchLook('half-shop', { protected: true, repos: ['acme/half-shop'], at: '2026-12-28T00:00:00.000Z' });
  assert.deepEqual((await w.look('half-shop')).repoQuestion, { kind: 'protect', repo: 'acme/half-shop' });
  w.post(await codeFor(w, 'pat', 'half-shop'), 'octo-admin', 'acme/half-shop');
  await w.say('pat', { action: 'check' }, 'half-shop');
  const done = await w.look('half-shop');
  assert.deepEqual([done.repoQuestion, done.product.branchProtected], [null, true]);
  assert.equal((w.hub.repos['acme/half-shop']!.rules as unknown[]).length, 4, 'the whole ruleset was added');
});

cases('an existing repo that is shown to be the team\'s is looked at in the same run: an unprotected one is recorded and warned about, nothing is changed', ANY, async (w) => {
  const pull = { type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } };
  for (const [name, rules, recorded, said] of [['open-shop', undefined, false, /Warning: an agent could merge its own work\. The default branch of acme\/open-shop is not protected/],
    ['safe-shop', [pull], true, /The default branch of acme\/safe-shop is protected/]] as const) {
    w.theirs(`acme/${name}`);
    if (rules) w.hub.repos[`acme/${name}`]!.rules = rules;
    const saved = await w.save('pat', { name, kind: 'existing', repos: [`acme/${name}`], pm: 'user:pat', techLead: 'user:pat' });
    assert.equal(saved.status, 201);
    const code = await codeFor(w, 'pat', name);
    // Before the proof nothing is registered, so nothing is said about its branch.
    await w.say('pat', { action: 'check' }, name);
    let seen = await w.look(name);
    assert.deepEqual([seen.product.repos, seen.product.branchLook, seen.product.flowRun!.state], [[], undefined, 'failed']);
    assert.doesNotMatch(seen.product.flowRun!.progress, /protected/);
    w.post(code, 'a-writer', `acme/${name}`);
    await w.say('pat', { action: 'check' }, name);
    seen = await w.look(name);
    assert.deepEqual(seen.product.repos, [`acme/${name}`]);
    assert.deepEqual([seen.product.branchLook?.protected, seen.product.branchLook?.repos], [recorded, [`acme/${name}`]]);
    assert.match(seen.product.flowRun!.progress, said);
    assert.equal(seen.product.flowRun!.state, 'succeeded');
    assert.doesNotMatch(JSON.stringify(seen.product.flowRun), new RegExp(code));
    assert.deepEqual(w.hub.repos[`acme/${name}`]!.rules, rules);
  }
});

cases('an existing product gets a board and sdlc.yaml: Flo merges her own pull request where an admin of the repo connected it, also where only admins have repos created', ADMINS, async (w) => {
  w.theirs('acme/old-shop');
  delete w.hub.sdlc['acme/old-shop'];
  await w.save('pat', OLD);
  assert.match((await w.look('old-shop')).repoQuestion.board, /^If acme\/old-shop has no sdlc\.yaml, Flo creates a board .* and merges it when the repo's own rules let her/, 'said before the product is connected');
  w.post(await codeFor(w, 'pat', 'old-shop'), 'octo-admin', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  const { ownership, ...asked } = w.wakes.at(-1)!.boardSetup;
  assert.deepEqual([asked.repo, asked.title, asked.columns.length > 2, asked.registered, Boolean(ownership.code_sha256)], ['acme/old-shop', 'Old Shop', true, undefined, true]);
  const seen = await w.look('old-shop');
  assert.equal(seen.flowRun.state, 'succeeded', seen.flowRun.failure);
  assert.deepEqual([seen.product.repos, seen.product.board, seen.product.boardUrl, seen.product.sdlcCommit, seen.product.boardPull, w.hub.boards], [['acme/old-shop'], 'acme/projects/7', 'https://github.com/orgs/acme/projects/7', 'e'.repeat(40), undefined, ['Old Shop']]);
  assert.match(w.hub.sdlc['acme/old-shop']!, /^# SDLC config for acme\/old-shop, written by Flo\. [\s\S]*\nbase_branch: "main"\nrequired_checks: \[\]\n[\s\S]*\n {2}project: acme\/projects\/7\n/);
  assert.deepEqual([w.hub.files, w.hub.pulls['acme/old-shop']!.filter((p: any) => p.state === 'closed').length], [{}, 1], 'by a pull request, not straight on the default branch');
});

test('the sdlc.yaml her tool writes for a repo that was there is the one of a new repo, without required checks', () => {
  const at = { repo: 'acme/old-shop', branch: 'yes', board: 'acme/projects/7', product: { scope_id: 'old-shop', name: 'Old: "Shop" #1', pm: 'user:pat', tech_lead: 'user:lee' } };
  const text = execFileSync('python3', ['-Bc', 'import json, sys\nsys.path.insert(0, sys.argv[1])\nimport onboard_product as s\ng = json.load(sys.stdin)\nprint(s._sdlc_text(g["repo"], g["branch"], g["board"], g["product"], "npm test"), end="")', SKILL], { input: JSON.stringify(at), encoding: 'utf8' });
  const ours = parse(buildSdlcYaml({ repo: at.repo, baseBranch: at.branch, board: at.board, scopeId: 'old-shop', name: at.product.name, pm: 'user:pat', techLead: 'user:lee' }));
  assert.deepEqual(parse(text), { ...ours, test_command: 'npm test' });
  assert.deepEqual(parse(text, { version: '1.1' }).base_branch, 'yes', 'a name, also for what reads older YAML');
});

test('a repo whose rules ask for a person: once that person merged, the portal notices by itself, and nobody starts Flo again', async () => {
  const w = await world(ANY, undefined, { hook: true });
  const retry = () => w.say('pat', { action: 'retry' }, 'old-shop');
  try {
    w.theirs('acme/old-shop');
    delete w.hub.sdlc['acme/old-shop'];
    w.hub.protected = true;
    const saved = await w.save('pat', { ...OLD, techLead: 'user:pat' });
    assert.equal(saved.status, 201, saved.text);
    w.post(await codeFor(w, 'pat', 'old-shop'), 'octo-admin', 'acme/old-shop');
    await w.say('pat', { action: 'check' }, 'old-shop');
    let seen = await w.look('old-shop') as any;
    const pull = 'https://github.com/acme/old-shop/pull/10';
    assert.deepEqual([seen.flowRun.state, seen.product.board, seen.product.boardPull.url, seen.product.boardPull.waits, seen.lookNow], ['succeeded', undefined, pull, 'person', pull]);
    assert.match(seen.startAgain, /A person merges it, because the rules of the branch ask .* Flo looks again on \d{4}-\d\d-\d\d at \d\d:\d\d UTC/);
    assert.doesNotMatch(JSON.stringify(w.hub.calls), /rulesets|protection/);
    // No look is due, and asking how it goes starts none, however late it is.
    const before = w.wakes.length;
    await w.round();
    w.later(6 * 60_000);
    await w.look('old-shop');
    await w.call('pat', 'GET', '/api/products/old-shop/enablement');
    assert.deepEqual([w.wakes.length, w.hooked.length], [before, 0]);
    await w.round();
    assert.equal(w.hooked.length, 1);
    assert.deepEqual(Object.keys(w.wakes.at(-1)!).filter((k) => /Setup|branch|Workflows|Access|onboarding/.test(k)), ['boardSetup'], 'she is asked for nothing else');
    assert.equal(w.wakes.at(-1)!.boardSetup.admin_connected, true);
    await w.round();
    assert.equal(w.hooked.length, 1, 'the next one is due ten minutes later');
    // The pull request is merged. Nobody opens the portal.
    w.hub.sdlc['acme/old-shop'] = w.hub.offeredSdlc!;
    w.later(10 * 60_000);
    await w.round();
    await w.round();
    const now = (await w.registry.get('old-shop'))!;
    assert.deepEqual([now.board, now.sdlcCommit, now.boardPull, now.flowRun!.state, w.hub.boards.length], ['acme/projects/7', 'f'.repeat(40), undefined, 'succeeded', 1]);
    w.later(60 * 60_000);
    await w.round();
    assert.equal(w.hooked.length, 2, 'nothing is left to look at');
    seen = await w.look('old-shop');
    assert.deepEqual([seen.lookNow, seen.startAgain, (await retry()).status], [undefined, undefined, 409]);
  } finally { w.close(); }
});

for (const [name, hook, close] of [['where the portal cannot wake Flo, a person makes her look', false, false], ['a pull request that a person closed: what to do, and she looks once a day whether that was done', true, true]] as const) {
  test(name, async () => {
    const w = await world(ANY, undefined, { hook });
    try {
      w.theirs('acme/old-shop');
      delete w.hub.sdlc['acme/old-shop'];
      const saved = await w.save('pat', { ...OLD, techLead: 'user:pat' });
    assert.equal(saved.status, 201, saved.text);
      // Someone who may only write to the repo is no admin, so their code is no yes to the merge.
      w.post(await codeFor(w, 'pat', 'old-shop'), 'a-writer', 'acme/old-shop');
      await w.say('pat', { action: 'check' }, 'old-shop');
      let seen = await w.look('old-shop') as any;
      assert.match(seen.startAgain, /the portal does not know that an admin of the repo connected this product/);
      if (close) (w.hub.pulls['acme/old-shop'] as any[]).forEach((p) => { p.state = 'closed'; });
      w.later(20 * 60_000);
      await w.round();
      await w.round();
      seen = await w.look('old-shop');
      if (close) {
        assert.deepEqual([w.hooked.length, seen.product.boardPull.closed, seen.lookNow], [1, true, seen.product.boardPull.url]);
        assert.match(seen.startAgain, /was closed.*A person reopens and merges it.*goes on by herself when it is merged/);
        w.later(23 * 60 * 60_000);
        await w.round();
        assert.equal(w.hooked.length, 1, 'not every hour');
        w.later(60 * 60_000);
        await w.round();
        assert.equal(w.hooked.length, 2, 'she looks whether it was reopened and merged');
        assert.match(w.wakes.at(-1)!.message, /was closed by a person\. Please look again/);
        // It was merged after all, and somebody removed the file: nothing can be reopened.
        (w.hub.pulls['acme/old-shop'] as any[]).forEach((p) => { p.merged_at = '2027-01-01T00:00:00Z'; });
        w.later(24 * 60 * 60_000);
        await w.round();
        await w.round();
        seen = await w.look('old-shop');
        assert.equal(seen.product.boardPull.removed, true);
        assert.match(seen.startAgain, /was removed later, so Flo adds it no second time\. A person adds sdlc\.yaml with backlog:.*goes on by herself when the file is there/);
        assert.doesNotMatch(seen.startAgain, /reopen/);
      } else {
        assert.equal(w.hooked.length, 0);
        assert.match(seen.startAgain, /the portal cannot wake Flo by itself/);
        w.hub.sdlc['acme/old-shop'] = w.hub.offeredSdlc!;
        assert.equal((await w.say('pat', { action: 'retry' }, 'old-shop')).status, 200);
        assert.equal(w.wakes.at(-1)!.boardSetup.admin_connected, undefined);
        assert.equal((await w.look('old-shop')).product.board, 'acme/projects/7');
      }
    } finally { w.close(); }
  });
}

test('without a service credential the looks go on too, and whoever opens the product sees what the last one found', async () => {
  const w = await world(ANY, undefined, { hook: true, token: false });
  try {
    w.theirs('acme/old-shop');
    delete w.hub.sdlc['acme/old-shop'];
    w.hub.protected = true;
    await w.save('pat', { ...OLD, techLead: 'user:pat' });
    w.post(await codeFor(w, 'pat', 'old-shop'), 'octo-admin', 'acme/old-shop');
    await w.say('pat', { action: 'check' }, 'old-shop');
    await w.look('old-shop');
    w.later(5 * 60_000);
    await w.round();
    // Its checks are through by the next look, so she merges it then.
    w.hub.protected = false;
    w.later(10 * 60_000);
    await w.round();
    assert.deepEqual([w.hooked.length, (await w.registry.get('old-shop'))!.board], [2, undefined]);
    assert.equal((await w.look('old-shop')).product.board, 'acme/projects/7');
  } finally { w.close(); }
});

test('the looks: 5, 15, 30 and 60 minutes, then hourly for a day, then daily for a week; those that were missed are one', () => {
  const pull = { url: 'x', waits: 'person' as const, why: '', since: new Date(0).toISOString(), looks: 0 };
  const minutes = LOOKS.map((ms) => ms / 60_000);
  assert.deepEqual([minutes.slice(0, 6), minutes[27], minutes[28], minutes.at(-1)], [[5, 15, 30, 60, 120, 180], 25 * 60, 49 * 60, (25 + 7 * 24) * 60]);
  assert.deepEqual([dueLook(pull, 4 * 60_000), dueLook(pull, 5 * 60_000), dueLook(pull, 40 * 60_000), dueLook({ ...pull, looks: 3 }, 40 * 60_000)], [undefined, 1, 3, undefined]);
  assert.deepEqual([nextLook({ ...pull, looks: 3 }), nextLook({ ...pull, looks: LOOKS.length }), dueLook({ ...pull, looks: LOOKS.length }, 1e12)], [60 * 60_000, undefined, undefined]);
  const closed = { ...pull, closed: true as const }, day = 24 * 60 * 60_000;
  assert.deepEqual([nextLook(closed), dueLook(closed, day - 1), dueLook(closed, 2.5 * day), nextLook({ ...closed, looks: 6 }), nextLook({ ...closed, looks: 7 })], [day, undefined, 2, 7 * day, undefined], 'one that a person closed: once a day for a week');
});

cases('a repo added to a brand-new product gets the one-time code like one of an existing product', ANY, async (w) => {
  await w.save('pat');
  const made = (await w.look('widget-shop')).product;
  assert.deepEqual([made.repos, made.flowRun!.state], [['acme/widget-shop'], 'succeeded'], made.flowRun!.failure);
  await w.registry.recordRepo('widget-shop', { reposToProve: ['acme/club-api'] });
  w.theirs('acme/club-api');
  assert.deepEqual((await w.look('widget-shop')).repoQuestion, { kind: 'prove', repo: 'acme/club-api' });
  w.post(await codeFor(w, 'pat', 'widget-shop'), 'a-writer', 'acme/club-api');
  await w.say('pat', { action: 'check' }, 'widget-shop');
  const wake = w.wakes.at(-1)! as any;
  assert.deepEqual([wake.onboarding, wake.repoAccess.repo, wake.product.repos], [undefined, 'acme/club-api', ['acme/widget-shop']]);
  const { product, repoQuestion: left } = await w.look('widget-shop');
  assert.deepEqual([product.repos, product.reposToProve, left, product.flowRun!.state], [['acme/widget-shop', 'acme/club-api'], undefined, null, 'succeeded'], product.flowRun!.failure);
  assert.deepEqual([product.board, product.sdlcCommit], [made.board, made.sdlcCommit]);
});

cases('a second repo of a product is looked at together with the first, and a check that fails changes nothing that was known', ANY, async (w) => {
  w.theirs('acme/one');
  await w.save('pat', { name: 'Two', kind: 'existing', repos: ['acme/one'], pm: 'user:pat', techLead: 'user:pat' });
  w.post(await codeFor(w, 'pat', 'two'), 'a-writer', 'acme/one');
  await w.say('pat', { action: 'check' }, 'two');
  assert.deepEqual((await w.look('two')).product.branchLook?.repos, ['acme/one']);
  await w.registry.recordRepo('two', { reposToProve: ['acme/two'] });
  w.theirs('acme/two');
  w.hub.repos['acme/two']!.rules = [{ type: 'pull_request', parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } }];
  const known = (await w.look('two')).product.branchLook;
  assert.equal(known?.protected, false);
  const code = await codeFor(w, 'pat', 'two');
  await w.say('pat', { action: 'check' }, 'two');
  assert.deepEqual((await w.look('two')).product.branchLook, known, 'nobody posted the code yet');
  w.post(code, 'a-writer', 'acme/two');
  await w.say('pat', { action: 'check' }, 'two');
  const { product } = await w.look('two');
  assert.deepEqual([product.repos, product.branchLook?.protected, product.branchLook?.repos], [['acme/one', 'acme/two'], false, ['acme/one', 'acme/two']]);
  assert.match(product.flowRun!.progress, /The default branch of acme\/one is not protected/);
  assert.doesNotMatch(product.flowRun!.progress, /did not say/);
});

cases('a yes to protecting an existing repo waits until the repo is proven, for a fleet admin too', ANY, async (w) => {
  w.theirs('acme/old-shop');
  const saved = await w.save('boss', { name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], pm: 'user:boss', techLead: 'user:pat', protectBranch: true });
  assert.deepEqual([saved.status, saved.body.repoQuestion], [201, prove('acme/old-shop')]);
  assert.equal(w.wakes.length, 0);
  // Someone who may only write is enough to register the repo, and not to protect it.
  w.post(await codeFor(w, 'pat', 'old-shop'), 'a-writer', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  assert.ok(w.wakes[0]!.repoAccess && w.wakes[0]!.branchProtection);
  assert.match(readFileSync(SKILL + '/fleet-skill.yaml', 'utf8'), /repoAccess together with branchCheck or branchProtection\. Then check_repo_access comes first/);
  assert.equal((await w.look('old-shop')).product.repos[0], 'acme/old-shop');
  assert.equal(w.hub.repos['acme/old-shop']!.rules, undefined);
  assert.deepEqual((await w.look('old-shop')).repoQuestion, { kind: 'protect', repo: 'acme/old-shop' });
  const code = await codeFor(w, 'pat', 'old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  let seen = await w.look('old-shop');
  assert.deepEqual([seen.repoQuestion.kind, seen.product.branchProtected, w.hub.repos['acme/old-shop']!.rules], ['not-proven', false, undefined]);
  w.post(code, 'octo-admin', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  seen = await w.look('old-shop');
  assert.equal(seen.flowRun.state, 'succeeded', seen.flowRun.failure);
  assert.deepEqual([seen.repoQuestion, seen.product.branchProtected, seen.product.repoOwnership!.provenBy], [null, true, 'user:pat']);
  assert.ok(w.hub.repos['acme/old-shop']!.rules);
});

cases('someone who said yes can still leave the repo as it is', ANY, async (w) => {
  await w.save('pat', { name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], protectBranch: true });
  const r = await w.say('pat', { action: 'leave' }, 'old-shop');
  assert.deepEqual([r.status, r.body.repoQuestion, r.body.product.branchProtectionYes], [200, prove('acme/old-shop'), undefined], 'whose repo it is stays open');
  assert.equal((await w.say('pat', { action: 'leave' }, 'old-shop')).status, 409);
});

cases('two people who look at the finished run at once both see it proven', ANY, async (w) => {
  await blocked(w);
  w.post(await codeFor(w));
  await w.say('pat', { action: 'check' });
  const seen = await Promise.all([w.look(), w.look(), w.look()]);
  assert.deepEqual(seen.map((s) => s.flowRun.state), ['succeeded', 'succeeded', 'succeeded']);
  assert.equal((await w.registry.get('widget-shop'))!.flowRun?.state, 'succeeded');
});

cases('a proof that no longer holds on GitHub can be given again', ANY, async (w) => {
  await blocked(w);
  w.post(await codeFor(w));
  w.hub.noBoards = true;
  await w.say('pat', { action: 'check' });
  assert.equal((await w.look()).product.repoOwnership?.githubLogin, 'octo-admin', 'proven, though onboarding stopped later');
  w.hub.noBoards = false;
  // The issue is gone, so the earlier proof is not enough.
  w.hub.issues = {};
  await w.say('pat', { action: 'retry' });
  assert.equal((await w.look()).repoQuestion.kind, 'not-proven');
  w.hub.admins['acme/widget-shop'] = 'new-admin';
  w.post(await codeFor(w), 'new-admin');
  await w.say('pat', { action: 'check' });
  const { product, flowRun } = await w.look();
  assert.deepEqual([flowRun.state, product.repoOwnership?.githubLogin], ['succeeded', 'new-admin'], flowRun.failure);
});

// ---- an existing repo is registered only by someone who can write to it

/** An existing product says what connecting its repo is a yes for. */
const prove = (repo: string, more: object = {}) => ({ kind: 'prove', repo, ...more, board: boardConsent(repo) });
const OLD = { name: 'Old Shop', kind: 'existing', repos: ['acme/old-shop'], pm: 'user:pat', techLead: 'user:lee' };

cases('someone without write access cannot register a repo, and someone with it can; Flo offers the job files there and changes nothing else', undefined, async (w) => {
  w.theirs('acme/old-shop');
  // The outsider can read the repo, so they can open an issue there, but not write to it.
  assert.equal((await w.save('outsider', { ...OLD, name: 'Not Mine', pm: 'user:outsider', techLead: 'user:outsider' })).status, 201);
  const bad = (await w.say('outsider', { action: 'code' }, 'not-mine')).body.proof.code as string;
  w.post(bad, 'reader-outsider', 'acme/old-shop');
  await w.say('outsider', { action: 'check' }, 'not-mine');
  const refused = (await w.call('outsider', 'GET', '/portal-api/products/not-mine')).body;
  assert.deepEqual([refused.product.repos, refused.flowRun.state, refused.repoQuestion], [[], 'failed', prove('acme/old-shop', { tried: true })]);
  assert.match(refused.flowRun.failure, /^It is not shown that acme\/old-shop belongs to the team of Not Mine, so it is not registered\./);
  assert.equal(await w.registry.productForRepo('acme/old-shop'), null);
  assert.equal((await w.call('outsider', 'GET', '/api/repos/acme/old-shop')).status, 404);

  // Someone else's attempt does not stand in the way of the team that has access. No company answer is needed for this.
  const saved = await w.save('pat', OLD);
  assert.deepEqual([saved.status, saved.body.product.repos, saved.body.repoQuestion, saved.body.flowRun], [201, [], prove('acme/old-shop'), null]);
  const code = await codeFor(w, 'pat', 'old-shop');
  w.post(code, 'a-dev', 'acme/old-shop');
  assert.equal((await w.say('pat', { action: 'check' }, 'old-shop')).status, 200);
  assert.doesNotMatch(JSON.stringify(w.wakes.at(-1)), new RegExp(code), 'Flo is given the hash, never the code');
  const [seen, again] = await Promise.all([w.look('old-shop'), w.look('old-shop')]);
  assert.deepEqual([seen.flowRun.state, again.flowRun.state], ['succeeded', 'succeeded'], seen.flowRun.failure);
  assert.deepEqual([seen.product.repos, seen.product.reposToProve, seen.repoQuestion], [['acme/old-shop'], undefined, null]);
  assert.deepEqual([seen.product.repoOwnership!.provenBy, seen.product.repoOwnership!.githubLogin, seen.product.repoOwnership!.permission], ['user:pat', 'a-dev', 'write']);
  assert.deepEqual(await w.registry.productForRepo('Acme/Old-Shop'), { productId: 'old-shop' });
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(code), 'the used code is not kept');
  // One pull request with the two files Tessa and Thanos start (docs/agent-ci-jobs.md), from a branch of its own.
  const at = '/repos/acme/old-shop';
  assert.deepEqual(w.changes(), [['POST', `${at}/git/refs`], ['PUT', `${at}/contents/.github/workflows/fleet-tessa.yml`], ['PUT', `${at}/contents/.github/workflows/fleet-thanos.yml`], ['POST', `${at}/pulls`]]);
  assert.deepEqual([w.hub.files, w.hub.boards], [{}, []], 'nothing on the default branch');
  assert.deepEqual(seen.product.agentJobs, { repo: 'acme/old-shop', branch: 'main', state: 'pull-request', url: 'https://github.com/acme/old-shop/pull/9' });
  // From now on it is taken.
  assert.equal((await w.say('outsider', { action: 'code' }, 'not-mine')).body.error, 'repo_claimed');
  assert.equal((await w.save('outsider', { ...OLD, name: 'Third' })).status, 400);
});

cases('a repo another product registered while a check was going is not taken over', ANY, async (w) => {
  w.theirs('acme/old-shop');
  await w.save('pat', OLD);
  w.post(await codeFor(w, 'pat', 'old-shop'), 'a-dev', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  await w.registry.register({ name: 'First', repos: ['acme/old-shop'], techLead: 'user:zoe', pm: 'user:zoe' });
  const seen = await w.look('old-shop');
  assert.deepEqual([seen.product.repos, seen.repoQuestion], [[], { kind: 'claimed', repo: 'acme/old-shop' }]);
  assert.deepEqual(await w.registry.productForRepo('acme/old-shop'), { productId: 'first' });
  const other = await w.say('pat', { action: 'other-repo', repo: 'acme/free' }, 'old-shop');
  assert.deepEqual([other.status, other.body.repoQuestion], [200, prove('acme/free')]);
});

cases('a Flo who makes the proof up registers nothing, nor does a check without a code', ANY, async (w) => {
  await w.save('pat', OLD);
  for (const action of ['check', 'retry']) assert.equal((await w.say('pat', { action }, 'old-shop')).body.error, 'code_needed');
  await codeFor(w, 'pat', 'old-shop');
  assert.equal((await w.say('lee', { action: 'check' }, 'old-shop')).body.error, 'code_needed', 'a code is for one person');
  for (const ownership of [undefined, { proven: true }, { proven: true, login: 'a-dev', issue: 5, code: 'fleet-owner-old-shop-' + '0'.repeat(32) }]) {
    w.flo.answer = () => ({ repo: 'acme/old-shop', ownership });
    await w.say('pat', { action: 'check' }, 'old-shop');
    const seen = await w.look('old-shop');
    assert.deepEqual([seen.product.repos, seen.flowRun.state, seen.repoQuestion.tried], [[], 'failed', true]);
  }
});

cases('another repo can be chosen until one is registered; the products API asks the same, and Flo is not told to go without a repo', ANY, async (w) => {
  const made = await w.call('pat', 'POST', '/api/products', { name: 'Api Shop', repos: ['acme/api-shop'], techLead: 'user:lee', pm: 'user:pat' });
  assert.deepEqual([made.status, made.body.product.repos, made.body.repoQuestion], [201, [], prove('acme/api-shop')]);
  await w.save('pat', { ...OLD, protectBranch: true });
  assert.equal((await w.say('pat', { action: 'other-repo', repo: 'not a repo' }, 'old-shop')).status, 400);
  const changed = await w.say('pat', { action: 'other-repo', repo: 'acme/right' }, 'old-shop');
  assert.deepEqual([changed.body.repoQuestion, changed.body.product.branchProtectionYes], [prove('acme/right'), undefined], 'a yes was for the other repo');
  w.theirs('acme/right');
  w.post(await codeFor(w, 'pat', 'old-shop'), 'a-dev', 'acme/right');
  await w.say('pat', { action: 'check' }, 'old-shop');
  assert.deepEqual((await w.look('old-shop')).product.repos, ['acme/right']);
  assert.equal((await w.say('pat', { action: 'other-repo', repo: 'acme/more' }, 'old-shop')).body.error, 'nothing_to_decide');
  assert.match((await w.call('pat', 'GET', '/ui/products/api-shop')).text, /acme\/api-shop is not registered for this product yet.*repo=api-shop/);
});

cases('a brand-new product cannot bring a repo with it', ANY, async (w) => {
  for (const as of ['outsider', 'boss'] as const) {
    const r = await w.save(as, { name: 'Evil', repos: ['acme/old-shop'], techLead: `user:${as}`, pm: `user:${as}` });
    assert.deepEqual([r.status, r.body.error], [400, 'registration_invalid']);
  }
  assert.deepEqual([await w.registry.list(), await w.registry.productForRepo('acme/old-shop')], [[], null]);
});

cases('an admin\'s code registers the repo and protects it in one go, when someone said yes', ANY, async (w) => {
  w.theirs('acme/old-shop');
  await w.save('pat', { ...OLD, protectBranch: true });
  w.post(await codeFor(w, 'pat', 'old-shop'), 'octo-admin', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  const seen = await w.look('old-shop');
  assert.deepEqual([seen.product.repos, seen.product.branchProtected, seen.repoQuestion], [['acme/old-shop'], true, null]);
  assert.match(seen.flowRun.progress, /is registered for Old Shop\. The default branch is protected\./);
  assert.ok(w.hub.repos['acme/old-shop']!.rules);
});

cases('choosing another repo ends an unfinished check: its late answer registers nothing and its code is never shown', ANY, async (w) => {
  for (const state of ['stuck', 'lost', 'unknown'] as const) {
    const id = `shop-${state}`;
    w.theirs(`acme/${id}`);
    await w.save('pat', { ...OLD, name: `Shop ${state}`, repos: [`acme/${id}`] });
    const code = await codeFor(w, 'pat', id);
    w.post(code, 'a-dev', `acme/${id}`);
    await w.say('pat', { action: 'check' }, id);
    const run = (await w.registry.get(id))!.flowRun!;
    await w.registry.recordFlowRun(id, { ...run, state, watch: { since: new Date().toISOString(), factoryState: 'WORKING' } });
    if (state === 'stuck') w.runs.set(run.runId, { runId: run.runId, state: 'WORKING' });
    else w.runs.delete(run.runId);
    const r = await w.say('pat', { action: 'other-repo', repo: 'acme/free' }, id);
    assert.deepEqual([r.status, r.body.repoQuestion, r.body.flowRun.runId], [200, prove('acme/free'), '']);
    assert.equal((await w.say('pat', { action: 'code' }, id)).status, 200);
    assert.doesNotMatch(JSON.stringify((await w.look(id)).product), new RegExp(code));
  }
});

cases('what Flo answers about a repo is kept without a code, and a protection she could not have made is not believed', ANY, async (w) => {
  w.theirs('acme/old-shop');
  await w.save('pat', { ...OLD, protectBranch: true });
  const code = await codeFor(w, 'pat', 'old-shop');
  // An answer in the wrong shape, and one that is cut where the code is.
  for (const answer of [{ repo: 'acme/old-shop', ownership: { login: 'a-dev', issue: '5', code } }, { repo: 'acme/old-shop', note: 'x'.repeat(1_930), more: code, stopped: 'github_failed' }]) {
    w.flo.answer = () => answer;
    await w.say('pat', { action: 'check' }, 'old-shop');
    assert.doesNotMatch(JSON.stringify((await w.look('old-shop')).product), /fleet-owner-/);
  }
  w.flo.answer = () => ({ repo: 'acme/old-shop', branchProtected: true, ownership: { proven: true, login: 'a-dev', issue: 5, code, permission: 'write' } });
  await w.say('pat', { action: 'check' }, 'old-shop');
  const seen = await w.look('old-shop');
  assert.deepEqual([seen.product.repos, seen.product.branchProtected, seen.repoQuestion.kind], [['acme/old-shop'], false, 'protect']);
});

cases('a start that was never confirmed is not taken for the check of another repo', ANY, async (w) => {
  await w.save('pat', OLD);
  await codeFor(w, 'pat', 'old-shop');
  w.flo.silent = true;
  assert.equal((await w.say('pat', { action: 'check' }, 'old-shop')).body.flowRun.state, 'unknown');
  w.flo.silent = false;
  const before = w.wakes.length;
  w.theirs('acme/right');
  await w.say('pat', { action: 'other-repo', repo: 'acme/right' }, 'old-shop');
  w.post(await codeFor(w, 'pat', 'old-shop'), 'a-dev', 'acme/right');
  await w.say('pat', { action: 'check' }, 'old-shop');
  assert.equal(w.wakes.length, before + 1, 'Flo is asked about the new repo');
  assert.deepEqual((await w.look('old-shop')).product.repos, ['acme/right']);
});

cases('a stop between registering the repo and storing its protection loses neither', ANY, async (w) => {
  w.theirs('acme/old-shop');
  await w.save('pat', { ...OLD, protectBranch: true });
  w.post(await codeFor(w, 'pat', 'old-shop'), 'octo-admin', 'acme/old-shop');
  await w.say('pat', { action: 'check' }, 'old-shop');
  const real = w.registry.recordBranchProtection;
  w.registry.recordBranchProtection = async () => { throw new Error('stopped'); };
  assert.equal((await w.call('pat', 'GET', '/portal-api/products/old-shop')).status, 500);
  w.registry.recordBranchProtection = real;
  const seen = await w.look('old-shop');
  assert.deepEqual([seen.product.repos, seen.product.branchProtected, seen.flowRun.state], [['acme/old-shop'], true, 'succeeded']);
});

test('of several repos one that cannot be shown can be left out, and the rest is used meanwhile', async () => {
  const registry = new InMemoryProductRegistry();
  const w = await world(ANY, registry);
  try {
    await registry.register({ name: 'Two', kind: 'existing', repos: [], reposToProve: ['acme/one', 'acme/two'], techLead: 'user:pat', pm: 'user:pat' }, 2);
    w.theirs('acme/one');
    w.post(await codeFor(w, 'pat', 'two'), 'a-dev', 'acme/one');
    await w.say('pat', { action: 'check' }, 'two');
    assert.deepEqual((await w.look('two')).repoQuestion, { kind: 'prove', repo: 'acme/two' });
    const dropped = await w.say('pat', { action: 'drop-repo' }, 'two');
    assert.deepEqual([dropped.status, dropped.body.product.repos, dropped.body.product.reposToProve, dropped.body.repoQuestion], [200, ['acme/one'], undefined, null]);
    assert.equal((await w.say('pat', { action: 'drop-repo' }, 'two')).status, 409);
  } finally { w.close(); }
});

cases('only admins may have repos protected: a team member shows whose the repo is, and does not start the protection', ADMINS, async (w) => {
  w.theirs('acme/old-shop');
  await w.save('boss', { ...OLD, protectBranch: true });
  for (const action of ['code', 'check', 'retry']) assert.equal((await w.say('pat', { action }, 'old-shop')).body.error, 'repo_creation_not_allowed', action);
  assert.equal((await w.say('pat', { action: 'leave' }, 'old-shop')).status, 200);
  w.post(await codeFor(w, 'pat', 'old-shop'), 'a-dev', 'acme/old-shop');
  assert.equal((await w.say('pat', { action: 'check' }, 'old-shop')).status, 200);
  assert.deepEqual((await w.look('old-shop')).product.repos, ['acme/old-shop']);
});

test('repos still to be shown, and one that was, are kept across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'to-prove-'));
  const registry = new FileProductRegistry(dir);
  await registry.register({ name: 'Two', kind: 'existing', repos: [], reposToProve: ['acme/one', 'acme/two'], techLead: 'user:pat', pm: 'user:pat' }, 2);
  const proof = { repo: 'acme/one', provenBy: 'user:pat', githubLogin: 'a-dev', issue: 1, provenAt: '', codeSha256: 'x', issuedAt: '', expiresAt: '', permission: 'write' as const };
  const again = new FileProductRegistry(dir);
  assert.equal(await again.productForRepo('acme/one'), null);
  await again.claimProvenRepo('two', 'ACME/one', proof);
  await again.claimProvenRepo('two', 'ACME/one', proof); // read twice
  await assert.rejects(again.claimProvenRepo('two', 'acme/three', proof), /did not ask/);
  const kept = (await new FileProductRegistry(dir).get('two'))!;
  assert.deepEqual([kept.repos, kept.reposToProve, kept.repoOwnership], [['ACME/one'], ['acme/two'], proof]);
});

// ---- the local stand-in, with no factory

test('with no factory the stand-in stops at an existing repo as well, and can prove nothing', async () => {
  const registry = new InMemoryProductRegistry();
  const taken = new Set(['acme/widget-shop']);
  const runner = new LocalFlowRunner({
    registry,
    repoCreator: { async createOrgRepo(_who, { org, name }) {
      if (taken.has(`${org}/${name}`)) throw new AccessLayerError('repo_exists', 'exists', 409);
      return { fullName: `${org}/${name}`, htmlUrl: '', defaultBranch: 'main', private: true, nodeId: 'R' };
    } },
    boardCreator: { createLinkedBoard: async () => ({ board: 'acme/projects/7', url: 'https://github.com/orgs/acme/projects/7' }) } as never,
    firstCommit: { writeFirstCommit: async () => ({ sha: 'abc1234' }) } as never,
    visibility: { canSeeRepo: async () => ({ canSee: true }) } as never,
  });
  const defaults = { github_org: 'acme', repo_name_rule: '{scope_id}', board_title_rule: '{name}' };
  const authorization = { principal: 'user:pat', sessionId: 's' };
  const start = async (more: object = {}) => runner.start({ product: (await registry.get('widget-shop'))!, authorization, defaults, ...more });
  await registry.register({ name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat' });
  await start();
  assert.deepEqual(repoQuestion((await registry.get('widget-shop'))!), { kind: 'exists', repo: 'acme/widget-shop' });
  await start({ proveOwnership: true });
  assert.equal(repoQuestion((await registry.get('widget-shop'))!)?.kind, 'not-proven');
  await registry.recordRepo('widget-shop', { repoName: 'widget-app' });
  assert.equal((await start()).state, 'succeeded');
  assert.deepEqual((await registry.get('widget-shop'))!.repos, ['acme/widget-app']);
});

// ---- kept on disk

test('codes, marks and what was decided about a repo survive a restart, and the code itself is never written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ownership-'));
  const first = new RepoOwnership({ dataDir: dir });
  const { code } = first.issue('widget-shop', 'acme/widget-shop', 'user:pat');
  const mark = first.mark('widget-shop');
  assert.doesNotMatch(readFileSync(join(dir, 'repo-ownership.json'), 'utf8'), new RegExp(code));
  const again = new RepoOwnership({ dataDir: dir });
  assert.equal(again.mark('widget-shop'), mark);
  const record = again.accept('widget-shop', 'Acme/Widget-Shop', 'user:pat', { login: 'octo-admin', issue: 5, code })!;
  assert.equal(record.repo, 'acme/widget-shop');
  again.spend(record);
  assert.equal(new RepoOwnership({ dataDir: dir }).open('widget-shop', 'acme/widget-shop', 'user:pat'), undefined, 'used');

  const registry = new FileProductRegistry(dir);
  await registry.register({ name: 'Widget Shop', kind: 'new', repos: [], techLead: 'user:pat', pm: 'user:pat' });
  await registry.recordRepo('widget-shop', { repoName: 'widget-app', repoOwnership: record });
  const kept = (await new FileProductRegistry(dir).get('widget-shop'))!;
  assert.deepEqual([kept.repoName, kept.repoOwnership], ['widget-app', record]);
});
