// What each skill's tools ask for is read from their code and compared with what the skill declares (scripts/skill-access.py).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
/** A call the check can read and may be made, but that is not on the list or among the actions yet. */
const listed = /ACCESS\.md is out of date|the GitHub actions in skill\.yaml are not what its tools call/;

function check(at = root) {
  const r = spawnSync('python3', [join(root, 'scripts/skill-access.py'), '--check', at], { encoding: 'utf8' });
  return { status: r.status, said: r.stdout + r.stderr };
}

/** A copy of what the check reads, with one change at a time. */
function copy(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const d of ['skills', 'process', 'thanos/src', 'qa/src', 'portal/src/github/identities.ts', 'installer/src/definition.ts']) cpSync(join(root, d), join(dir, d), { recursive: true });
  return (file: string, from: string, to: string, extra?: string) => {
    const was = readFileSync(join(dir, file), 'utf8');
    assert.ok(was.includes(from), `${file} holds ${from}`);
    writeFileSync(join(dir, file), was.replace(from, () => to));
    if (extra) { mkdirSync(dirname(join(dir, extra)), { recursive: true }); writeFileSync(join(dir, extra), ''); }
    const out = check(dir);
    if (extra) rmSync(join(dir, extra));
    writeFileSync(join(dir, file), was);
    return out;
  };
}

test('every skill declares what its tools and commands ask for, and skills/ACCESS.md lists it', () => {
  const { status, said } = check();
  assert.equal(status, 0, said);
});

test('a new request cannot hide in the way it is written', (t) => {
  const change = copy(t);
  const file = 'skills/self-check/open_checked.py';
  const line = '    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))';
  const imports = 'import urllib.request\n';
  const own = /which can send a request of its own|sends a request of its own/;
  const secrets = /GET \/repos\/\{\}\/actions\/secrets has no permission/;
  const program = /names the program|starts a program/;
  const cases: Array<[string, RegExp, string?]> = [
    // A reader or sender under another name, or handed on.
    ['read(path=f"/repos/{repo}/issues/1/labels")', /is not its first argument/],
    ['get = read; get(f"/repos/{repo}/issues/1/labels")', /read is handed on and not called/],
    ['list(map(read, [f"/repos/{repo}/issues/1/labels"]))', /read is handed on and not called/],
    ['send = _send; send("POST", f"/repos/{repo}/merges", {})', /_send is handed on and not called/],
    ['fleet_github.read(f"/repos/{repo}/issues/1/labels")', listed, 'import fleet_github\n'],
    ['gh_read(f"/repos/{repo}/issues/1/labels")', /under another name/, 'from fleet_github import read as gh_read\n'],
    // Another way to the network.
    ['urlopen("https://api.github.com")', own, 'from urllib.request import urlopen\n'],
    ['http.client.HTTPSConnection("api.github.com").request("POST", "/")', own],
    ['requests.post("https://api.github.com")', own, 'import requests\n'],
    ['subprocess.run(["gh", "api", "-X", "POST", "/repos/a/b/merges"])', program],
    ['subprocess.run(["env", "/usr/bin/gh", "api"])', program],
    ['tool = "curl"; subprocess.run([tool, "https://api.github.com"])', program],
    ['subprocess.run("cd x && gh pr merge 1", shell=True)', program],
    ['subprocess.run(["sh", "-c", "gh pr merge 1"])', program],
    ['os.system("curl https://api.github.com")', program],
    ['_git(Path("."), "push", "origin", "HEAD")', /pushes with git/],
    // A path that is not all there.
    ['[read(f"/repos/{repo}/{k}") for k in ("actions/secrets", "hooks")]', /GET \/repos\/\{\}\/\{\} has no permission/],
    ['p = f"/repos/{repo}"; p += "/actions/secrets"; read(p)', /the path of this request cannot be read/],
    ['_get(repo, "/actions/secrets")', secrets, 'def _get(repo, rest):\n    return read(f"/repos/{repo}{rest}")\n\n\n'],
    ['_get(repo, "/actions/secrets")', secrets, 'def _get(repo, rest):\n    return read("/repos/" + repo + rest)\n\n\n'],
    ['_get(repo, f"/repos/{repo}/actions/secrets")', secrets, 'def _get(repo, path=None):\n    if path is None:\n        path = f"/repos/{repo}"\n    return read(path)\n\n\n'],
    ['target = f"{repo}/{story}"; read(f"/repos/{target}")', /GET \/repos\/\{\}\/\{\} has no permission/],
    // The callers of a helper cannot all be read.
    ['list(map(_get, [repo], ["/actions/secrets"]))', /the path of this request cannot be read/, 'def _get(repo, rest):\n    return read(f"/repos/{repo}{rest}")\n\n\n'],
    ['_get(*[repo, "/actions/secrets"])', /the path of this request cannot be read/, 'def _get(repo, rest):\n    return read(f"/repos/{repo}{rest}")\n\n\n'],
    // Where the call is.
    ['asyncio.run(_later(repo))', listed, 'async def _later(repo):\n    read(f"/repos/{repo}/issues/1/labels")\n\n\n'],
    ['_TABLE["x"](repo)', listed, '_TABLE: dict = {"x": lambda repo: read(f"/repos/{repo}/issues/1/labels")}\n'],
    // GraphQL: a second operation, and data further down.
    ['_write("POST", "/graphql", {"query": "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { x } mergePullRequest(input: {pullRequestId: $id}) { x } }"})', /mergePullRequest has no permission/],
    ['_write("POST", "/graphql", {"query": "query{viewer{login email}}"})', /viewer\.email has no permission/],
    ['_write("POST", "/graphql", {"query": "query($o:String!,$n:String!){repository(owner:$o,name:$n){issues(first:5){nodes{timelineItems(first:5){nodes{... on PullRequest{reviews(first:5){nodes{body}}}}}}}}}"})', /repository…PullRequest has no permission/],
    ['_write("POST", "/graphql", {"query": "query A($l:String!){organization(login:$l){id}} query B{viewer{login}}"})', /more than one operation/],
    ['_write("POST", "/graphql", {"query": "query A($l:String!){organization(login:$l){...More projectsV2(first:5){nodes{id}}}}"})', /with a fragment/],
  ];
  for (const [call, expected, top] of cases) {
    const was = readFileSync(join(root, file), 'utf8');
    assert.ok(was.includes(imports) && was.includes(line));
    const { status, said } = change(file, was, was.replace(imports, () => imports + (top ?? '')).replace(line, () => `    ${call}\n${line}`));
    assert.equal(status, 1, `${call}\n${said}`);
    assert.match(said, expected);
  }
  // Python the check does not look at.
  const folder = change('skills/self-check/skill.yaml', 'id: self-check', 'id: self-check', 'skills/self-check/lib/gh.py');
  assert.match(folder.said, /self-check\/lib\/gh\.py: Python in a folder of a skill is not read/);
  // A forwarding function with a request of its own.
  const forward = change('skills/triage/triage.py', '    if callable(path):\n', '    fleet_portal.call("POST", "/api/audit", {})\n    if callable(path):\n');
  assert.match(forward.said, /triage: a tool calls POST \/api\/audit/);

  // Commands: each form is read, or refused.
  const setup = "callPortal('PUT', '/api/agent/tessa-setup', record)";
  for (const [to, expected] of [
    ['callPortal("PUT", "/api/agent/x", record)', /a command calls PUT \/api\/agent\/x/],
    ["callPortal(\n    'PUT', '/api/agent/x', record)", /a command calls PUT \/api\/agent\/x/],
    ["callPortal('PUT', portalPath(o.product, 'x'), record)", /a command calls PUT \/api\/agent\/products\/\{\}\/x/],
    ["callPortal('PUT', where, record)", /setup\.ts:\d+: this portal call cannot be read/],
    ["callPortal(how, '/api/agent/tessa-setup', record)", /this portal call cannot be read/],
    ["callPortal('PUT', '/api/agent/tessa-setup' + '/x', record)", /this portal call cannot be read/],
    ["[callPortal].map((c) => c('PUT', '/x'))[0]!", /this portal call cannot be read/],
  ] as const) {
    const { status, said } = change('qa/src/setup.ts', setup, to);
    assert.equal(status, 1, `${to}\n${said}`);
    assert.match(said, expected);
  }
  assert.match(change('qa/src/setup.ts', 'import { callPortal, ', 'import { callPortal as portal, ').said, /imported under another name/);
  // An import over several lines and a comment are no calls.
  assert.equal(change('qa/src/setup.ts', 'import { callPortal, onFactory }', 'import {\n  callPortal,\n  onFactory,\n}').status, 0);
  assert.equal(change('qa/src/setup.ts', setup, `${setup} /* callPortal is asked once */`).status, 0);
});

test('every call of a tool and every call an agent makes on its own is an action of the skill, and nothing else is', (t) => {
  const change = copy(t);
  const stale = (skill: string) => new RegExp(`${skill}: the GitHub actions in skill\\.yaml are not what its tools call and its agent does`);
  const merge = '    path: /repos/{owner}/{repo}/pulls/{id}/merge\n';
  const cases: Array<[string, string, string, RegExp]> = [
    ['skills/flow-ops/skill.yaml', merge, merge.replace('merge', 'update-branch'), stale('flow-ops')],
    ['skills/self-check/skill.yaml', '    method: PATCH\n    path: /repos/{owner}/{repo}/pulls/{id}\n', '    method: PUT\n    path: /repos/{owner}/{repo}/pulls/{id}/merge\n', stale('self-check')],
    ['skills/agent-calls.txt', 'rev | GET /repos/{}/commits/{}/check-runs |', 'rev | PUT /repos/{}/pulls/{}/update-branch |', stale('review')],
    ['skills/agent-calls.txt', 'flow | GET /repos/{}/commits/{}/check-runs |', 'flow | PUT /repos/{}/pulls/{}/update-branch |', stale('stories')],
    ['skills/board-ops/pin_check.py', 'rec(read(f"/repos/{source}"))', 'rec(read(f"/repos/{source}/commits"))', stale('board-ops')],
    // A tool that writes, in a skill two agents have: both could make that write.
    ['installer/src/definition.ts', "skills: [skill('review'), skill('tally')", "skills: [skill('review'), skill('onboard-product'), skill('tally')", /onboard-product: its tools write to GitHub \(POST [\s\S]*PUT \/repos\/\{\}\/contents\/sdlc\.yaml[\s\S]*\) and flow and rev adopt it/],
    // Archie's calls are in a skill Flo has too, so a write only Archie makes would be Flo's as well.
    ['skills/agent-calls.txt', 'thanos | POST /repos/{}/issues |', 'archie | POST /repos/{}/pulls/{}/reviews |', /of archie is in the skill triage, so flow gets it too/],
  ];
  for (const [file, from, to, expected] of cases) {
    const { status, said } = change(file, from, to);
    assert.equal(status, 1, `${file}: ${to}\n${said}`);
    assert.match(said, expected);
  }
});

test('only Flo has the REST call that merges and only Rev the one that approves, whatever skills an agent has (GraphQL is one address for all: skills/ACCESS.md)', () => {
  const definition = readFileSync(join(root, 'installer/src/definition.ts'), 'utf8');
  const skills = new Map([...definition.matchAll(/role: '(\w+)', identity:[\s\S]*?skills: \[([\s\S]*?)\],\n/g)].map((m) => [m[1]!, [...m[2]!.matchAll(/skill\('([\w-]+)'\)/g)].map((s) => s[1]!)]));
  assert.equal(skills.size, 6);
  skills.get('thanos')!.push('cloud-deploy'); // in place of aws-deploy on a factory in Google Cloud
  const who = (action: string) => [...skills].filter(([, ids]) => ids.some((id) => readFileSync(join(root, 'skills', id, 'skill.yaml'), 'utf8').includes(action))).map(([role]) => role);
  assert.deepEqual(who('    method: PUT\n    path: /repos/{owner}/{repo}/pulls/{id}/merge\n'), ['flow']);
  assert.deepEqual(who('    method: POST\n    path: /repos/{owner}/{repo}/pulls/{id}/reviews\n'), ['rev']);
  // A new repo's ruleset, its topics and the repo itself are made with a person's sign-in, by no agent.
  for (const never of ['path: /repos/{owner}/{repo}/rulesets', 'path: /repos/{owner}/{repo}/topics', 'path: /orgs/{org}/repos']) assert.deepEqual(who(never), [], never);
  for (const never of ['    method: DELETE\n    path: /repos/{owner}/{repo}\n', '/hooks', '/actions/secrets', '/protection', '/{repo}/**']) assert.deepEqual(who(never), [], never);
});

test('a call or a declaration that does not match the other fails, and so does a call the check cannot read', (t) => {
  const change = copy(t);
  const selfCheck = 'skills/self-check/open_checked.py';
  const cases: Array<[string, string, string, RegExp]> = [
    // GitHub: a permission taken away, a new write, a new GraphQL operation.
    ['skills/onboard-product/fleet-skill.yaml', 'workflows: write, ', '', /onboard-product: its tools need workflows: write/],
    ['skills/self-check/fleet-skill.yaml', 'pull_requests: write', 'pull_requests: read', /self-check: its tools need pull_requests: write/],
    ['skills/rules/rule_change.py', 'files = read_all(f"/repos/{repo}/pulls/{int(pr)}/files")', 'files = read_all(f"/repos/{repo}/issues/{int(pr)}/comments")', /rules: its tools need issues: read/],
    [selfCheck, '_send("POST", f"/repos/{repo}/pulls"', '_send("POST", f"/repos/{repo}/merges"', /POST \/repos\/\{\}\/merges has no permission/],
    [selfCheck, '"convertPullRequestToDraft"', '"enablePullRequestAutoMerge"', /GraphQL operation enablePullRequestAutoMerge has no permission/],
    // The portal: a call not declared, by a tool and by a command, and a declaration nothing uses.
    ['skills/triage/triage.py', '/size-check"', '/close"', /triage: a tool calls POST \/api\/small-work\/\{\}\/close[\s\S]*triage: skill\.yaml declares POST \/api\/small-work\/\{\}\/size-check in the portal, which nothing calls/],
    ['qa/src/setup.ts', "'/api/agent/tessa-setup'", "'/api/agent/other-setup'", /qa: a command calls PUT \/api\/agent\/other-setup/],
    // The agent's own writes, against the least its GitHub App holds.
    ['skills/agent-calls.txt', 'thanos | POST /repos/{}/statuses/{} | statuses: write', 'thanos | git push | contents: write', /thanos: its work needs contents: write/],
    ['portal/src/github/identities.ts', "archie: { metadata: 'read', contents: 'read', issues: 'write' }", "archie: { metadata: 'read', contents: 'read', issues: 'read' }", /archie: its work needs issues: write/],
    ['portal/src/github/identities.ts', "cody: { metadata: 'read',", "cody: { metadata: 'read', checks: 'read',", /cody: checks: read is no longer missing/],
    ['portal/src/github/identities.ts', "pull_requests: 'write', issues: 'write', checks: 'read', statuses: 'read' },\n  archie:", "pull_requests: 'write', checks: 'read', statuses: 'read' },\n  archie:", /rev: its work needs issues: write/],
    // What cannot be read is not a pass.
    [selfCheck, '_send("POST", f"/repos/{repo}/pulls"', '_send(VERB, f"/repos/{repo}/pulls"', /the method and path of this request are not written out/],
    ['skills/rules/rule_change.py', 'read(f"/repos/{repo}")', 'read(somewhere(repo))', /the path of this request cannot be read/],
    [selfCheck, '    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))', '    urllib.request.urlopen("https://api.github.com")\n    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))', /sends a request of its own/],
    // A new call that is allowed still has to be on the list.
    [selfCheck, 'read(f"/repos/{repo}/issues/{story}")', 'read(f"/repos/{repo}/issues/{story}/labels")', listed],
  ];
  for (const [file, from, to, expected] of cases) {
    const { status, said } = change(file, from, to);
    assert.equal(status, 1, `${file}: ${to}\n${said}`);
    assert.match(said, expected);
  }
});
