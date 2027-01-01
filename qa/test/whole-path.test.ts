// The whole path on stand-ins: a map version is approved, Flo is started once, a pull request is reviewed and gated,
// takes its turn in the test environment, is deployed and tested, and gives the turn back. The factory and GitHub are
// local fakes, the cloud is the local one, and the browser and the database are real.
import { wokenWith } from '../../portal/test/helpers/woken-with.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentAssertions } from '../../portal/src/agent-assertion.ts';
import { ROUTES } from '../../portal/src/access-policy.ts';
import { InMemoryConfigStore } from '../../portal/src/config/store.ts';
import { gateQaResult } from '../../portal/src/qa/gate.ts';
import { InMemoryProductRegistry } from '../../portal/src/registry/product.ts';
import { runMergeGate, type GitHubGet } from '../../portal/src/review/merge-gate.ts';
import { createPortal, unconfiguredInspector } from '../../portal/src/server.ts';
import { MemorySessionStore } from '../../portal/src/session.ts';
import { draftsWithOwnMaps } from '../../portal/test/fixtures/own-maps.ts';
import { assertNoOtherTurn, deployInTurn, turnStore } from '../../thanos/src/deploy-in-turn.ts';
import { apply, destroy } from '../../thanos/src/provision.ts';
import { validateEnvironment, writeEnvironment } from '../../thanos/src/record.ts';
import { isActive, type Turn } from '../../thanos/src/turns.ts';
import { runTessaOnEnvironment } from '../src/environment.ts';

const PRODUCT = 'widget-shop';
const REPO = 'example-org/widget-shop';
const MAP = 'epic-40';
const PR = 7;
const HEAD = 'c'.repeat(40);
const root = fileURLToPath(new URL('../../', import.meta.url));

/** The factory: who is asking, and starting Flo. It counts the starts. */
async function fakeFactory() {
  const starts: Array<Record<string, any>> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== 'Bearer tok') return json(401, {});
    if (req.url === '/api/v1/whoami') return json(200, { actor: 'user:pat.po', roles: [] });
    if (req.url!.endsWith('/wake')) { starts.push(JSON.parse(raw)); return json(202, { runId: `run-${starts.length}`, state: 'WORKING' }); }
    if (req.url!.startsWith('/api/v1/runs/')) return json(200, { state: 'WORKING' });
    return json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, starts, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** GitHub's answers for the one pull request. `approval` is Rev's review, when there is one. */
function github(approval?: string): GitHubGet {
  const answers: Record<string, unknown> = {
    [`/repos/${REPO}/pulls/${PR}`]: { number: PR, state: 'open', draft: false, user: { login: 'example-cody[bot]' }, head: { sha: HEAD }, base: { ref: 'main', repo: { default_branch: 'main' } }, changed_files: 1 },
    [`/repos/${REPO}/contents/sdlc.yaml?ref=main`]: { content: Buffer.from('required_checks: [test]\nreview:\n  reviewer_login: example-rev[bot]\n').toString('base64') },
    [`/repos/${REPO}/pulls/${PR}/reviews?per_page=100&page=1`]: approval ? [{ user: { login: 'example-rev[bot]' }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-01-02T00:00:00Z', body: approval }] : [],
    [`/repos/${REPO}/issues/${PR}/comments?per_page=100&page=1`]: [],
    [`/repos/${REPO}/branches/main`]: { name: 'main' },
    [`/repos/${REPO}/rules/branches/main`]: [],
    [`/repos/${REPO}/commits/${HEAD}/check-runs?per_page=100&page=1`]: { check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', app: { id: 1 } }] },
    [`/repos/${REPO}/commits/${HEAD}/status?per_page=100&page=1`]: { statuses: [] },
  };
  return async (path) => (path in answers ? { status: 200, body: answers[path] } : { status: 404, body: {} });
}

/** The tally tool as Rev calls it on a factory. */
function tallyVotes(args: object): { ok: boolean; outcome: string; report: string } {
  const code = 'import json,sys; import tally; print(next(t for t in tally.tools() if t["name"]=="tally_votes")["handler"](json.loads(sys.argv[1]), {}))';
  return JSON.parse(execFileSync('python3', ['-B', '-c', code, JSON.stringify(args)], { cwd: join(root, 'skills/tally'), encoding: 'utf8' }));
}

test('approve, start once, review, merge gate, turn, deploy, QA, release', { timeout: 240_000 }, async () => {
  const factory = await fakeFactory();
  const sessions = new MemorySessionStore();
  const registry = new InMemoryProductRegistry();
  await registry.register({ name: 'Widget Shop', repos: [REPO], techLead: 'user:pat.po', pm: 'user:pat.po', team: [{ id: 'user:pat.po', role: 'product_owner' }] } as never);
  // She keeps the stories on its board, so she is told to go only once that is known.
  await registry.recordNewProductSetup('widget-shop', { board: 'acme/projects/1', boardUrl: 'https://github.com/orgs/acme/projects/1', sdlcCommit: 'a'.repeat(40) });
  const portal = createPortal({
    // As on a factory, so that the addresses for agents are there; nobody here is an agent.
    agentAssertions: new AgentAssertions({ issuer: 'agent-factory', audience: 'addon:fleet', jwksUrl: 'http://127.0.0.1:9/jwks', agents: new Map() }),
    registry, sessions, configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector, actor: () => 'unused',
    drafts: draftsWithOwnMaps(PRODUCT), factoryUrl: factory.url,
  });
  await new Promise<void>((r) => portal.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
  const session = sessions.create('user:pat.po', { accessToken: 'tok', clientId: 'c', tokenEndpoint: `${factory.url}/token`, resource: factory.url });
  const post = async (path: string, body: object = {}) => {
    const res = await fetch(base + path, { method: 'POST', headers: { cookie: `portal_session=${session.id}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const stateDir = mkdtempSync(join(tmpdir(), 'whole-path-'));
  const env = validateEnvironment({ product: PRODUCT, cloud: 'local', environment: 'test' }).record!;
  let made = false;
  try {
    // Nobody signed in gets an answer from any address that is not on the public list, on a portal with a factory.
    for (const rule of ROUTES.filter((r) => r.access !== 'public')) {
      for (const method of rule.methods === '*' ? ['GET', 'POST', 'PUT'] : rule.methods.split(' ')) {
        const path = rule.path.replace(':product', PRODUCT).replace('/**', '/x').replace(/:[a-z]+/g, 'x');
        const res = await fetch(base + path, { method, redirect: 'manual', ...(method === 'GET' || method === 'HEAD' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }) });
        await res.arrayBuffer();
        assert.equal(res.status, 401, `${method} ${rule.path}`);
      }
    }

    // Approve exactly the version shown, then start. Going again starts nothing.
    const maps = `/api/products/${PRODUCT}/maps/${MAP}`;
    assert.equal((await post(`${maps}/go`)).status, 409, 'not before it is approved');
    assert.equal((await post(`${maps}/approve`, { revision: 2 })).status, 409, 'not a version that is not the current one');
    assert.equal((await post(`${maps}/approve`, { revision: 1 })).status, 201);
    const go = await post(`${maps}/go`);
    assert.equal(go.body.flow.runId, 'run-1', JSON.stringify(go.body));
    await Promise.all([post(`${maps}/go`), post(`${maps}/go`)]);
    assert.equal(factory.starts.length, 1);
    const told = wokenWith(factory.starts[0]!.input);
    assert.deepEqual([told.map.id, told.map.revision], [MAP, 1]);

    // A round with a kept bug does not merge; the clean one does, at the head it names.
    const jurors = [1, 2, 3];
    const bug = { severity: 'bug', file: 'server.ts', line: 3, finding: 'the note is not saved' };
    const round = (findings: object[]) => tallyVotes({
      pr: PR, head_sha: HEAD, round: 1, reviews: jurors.map((n) => ({ juror: `juror-${n}`, findings })),
      ballots: findings.length ? jurors.map((n) => ({ voter: `voter-${n}`, votes: [{ finding_id: 'm1', vote: 'keep' }] })) : [],
    });
    assert.equal((await runMergeGate(github(), { repo: REPO, pr: PR })).reason, 'no_approval');
    const sentBack = round([bug]);
    assert.equal(sentBack.outcome, 'send_back');
    assert.equal((await runMergeGate(github(sentBack.report), { repo: REPO, pr: PR })).reason, 'verdict_is_not_approve');
    const clean = round([]);
    assert.equal(clean.outcome, 'approve');
    assert.deepEqual(await runMergeGate(github(clean.report), { repo: REPO, pr: PR }), { merge: true, reason: 'jury_approval', head_sha: HEAD, approved_by: 'example-rev[bot]' });

    // Take the turn and deploy that head. Another pull request has to wait.
    await writeEnvironment(stateDir, env);
    await apply(stateDir, env);
    made = true;
    const buildDir = join(root, 'thanos/sample-product');
    const deployed = await deployInTurn({ stateDir, env, sha: HEAD, pr: PR, buildDir }, { waitMinutes: 0, testMinutes: 30 });
    assert.ok('record' in deployed, JSON.stringify(deployed));
    assert.equal(deployed.record.status, 'deployed', deployed.record.reason);
    await assert.rejects(assertNoOtherTurn({ stateDir, env, sha: 'd'.repeat(40), pr: PR + 1, buildDir }));
    const turn = async () => (await (await turnStore({ stateDir, env })).read<Turn>())?.value;
    assert.equal(isActive(await turn()), true);

    // Tessa tests what is deployed, Flo gates on her result, and the turn is free again.
    const tested = await runTessaOnEnvironment({
      stateDir, product: PRODUCT, storyMarkdown: readFileSync(new URL('../fixtures/story-notes.md', import.meta.url), 'utf8'), story: 1,
      repo: REPO, pr: PR, head_sha: HEAD, artifact_dir: join(stateDir, 'out'),
    });
    assert.equal(tested.result.overall, 'pass', JSON.stringify(tested.result.criteria));
    const gate = gateQaResult({ result: tested.result, current_head_sha: HEAD });
    assert.equal(gate.action, 'move-to-review', JSON.stringify(gate));
    assert.notEqual(gateQaResult({ result: tested.result, current_head_sha: 'd'.repeat(40) }).action, 'move-to-review', 'a result for another head does not count');
    assert.equal(tested.turn?.released, true, tested.turn?.detail);
    assert.equal(isActive(await turn()), false);
    await assertNoOtherTurn({ stateDir, env, sha: 'd'.repeat(40), pr: PR + 1, buildDir });
  } finally {
    if (made) await destroy(stateDir, env);
    for (const s of [portal, factory.server]) { s.closeAllConnections(); s.close(); }
  }
});
