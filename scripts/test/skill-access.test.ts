// What each skill's tools ask for is read from their code and compared with what the skill declares (scripts/skill-access.py).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

function check(at = root) {
  const r = spawnSync('python3', [join(root, 'scripts/skill-access.py'), '--check', at], { encoding: 'utf8' });
  return { status: r.status, said: r.stdout + r.stderr };
}

/** A copy of what the check reads, with one change at a time. */
function copy(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'skill-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const d of ['skills', 'process', 'thanos/src', 'qa/src', 'portal/src/github/identities.ts', 'installer/src/definition.ts']) cpSync(join(root, d), join(dir, d), { recursive: true });
  return (file: string, from: string, to: string) => {
    const was = readFileSync(join(dir, file), 'utf8');
    assert.ok(was.includes(from), `${file} holds ${from}`);
    writeFileSync(join(dir, file), was.replace(from, to));
    const out = check(dir);
    writeFileSync(join(dir, file), was);
    return out;
  };
}

test('every skill declares what its tools and commands ask for, and skills/ACCESS.md lists it', () => {
  const { status, said } = check();
  assert.equal(status, 0, said);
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
    ['skills/agent-writes.txt', 'thanos | POST /repos/{}/statuses/{} | statuses: write', 'thanos | git push | contents: write', /thanos: its work needs contents: write/],
    ['portal/src/github/identities.ts', "archie: { metadata: 'read', contents: 'read', issues: 'write' }", "archie: { metadata: 'read', contents: 'read', issues: 'read' }", /archie: its work needs issues: write/],
    ['portal/src/github/identities.ts', "pull_requests: 'write', issues: 'read' },\n  rev:", "pull_requests: 'write', issues: 'write' },\n  rev:", /cody: issues: write is no longer missing/],
    // What cannot be read is not a pass.
    [selfCheck, '_send("POST", f"/repos/{repo}/pulls"', '_send(VERB, f"/repos/{repo}/pulls"', /the method of this request is not written out/],
    ['skills/rules/rule_change.py', 'read(f"/repos/{repo}")', 'read(somewhere(repo))', /the path of this request cannot be read/],
    [selfCheck, '    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))', '    urllib.request.urlopen("https://api.github.com")\n    base = text(rec(read(f"/repos/{repo}")).get("default_branch"))', /sends a request of its own/],
    // A new call that is allowed still has to be on the list.
    [selfCheck, 'read(f"/repos/{repo}/issues/{story}")', 'read(f"/repos/{repo}/issues/{story}/labels")', /ACCESS\.md is out of date/],
  ];
  for (const [file, from, to, expected] of cases) {
    const { status, said } = change(file, from, to);
    assert.equal(status, 1, `${file}: ${to}\n${said}`);
    assert.match(said, expected);
  }
});
