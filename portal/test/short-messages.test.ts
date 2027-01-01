// What the fleet's own programs start an agent with is one short, plain sentence and the data. The steps and the answer's format are in
// the agent's skills (process/portal-wakes.md, skills/onboard-product), which a factory does not read as a person's input.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FactoryArchieRunner } from '../src/intake/factory-archie.ts';
import { InMemoryProductRegistry, type Product } from '../src/registry/product.ts';
import { MemorySessionStore } from '../src/session.ts';
import { FactoryFlowRunner } from '../src/setup/factory-flow.ts';
import { RepoOwnership } from '../src/setup/repo-ownership.ts';
import { BOARD_SKILLS, CHAT_SKILLS, NEEDED_SKILLS, olderVersion, skillsUnread } from '../src/setup/skill-versions.ts';
import { wakeCommand, wakeThanos } from '../../thanos/src/wake.ts';
import { wokenWith } from './helpers/woken-with.ts';

const root = new URL('../../', import.meta.url);
const read = (f: string) => readFileSync(new URL(f, root), 'utf8');
const DEFAULTS = {
  github_org: 'example-org',
  repo_name_rule: '{scope_id}',
  repo_visibility: 'private',
  board_title_rule: '{name} board',
  board_columns: ['Backlog', 'In Progress', 'Done'],
  base_branch: 'main',
  required_checks: ['test'],
  backlog_tool: 'github',
};
const yes = { repo: 'example-org/shop', confirmedBy: 'user:pat', confirmedAt: '2026-12-27T00:00:00Z' };
const proof = { repo: 'example-org/shop', provenBy: 'user:pat', githubLogin: 'octo', issue: 7, provenAt: '2026-12-27T01:00:00.000Z', codeSha256: 'a'.repeat(64), issuedAt: '2026-12-27T00:00:00.000Z', expiresAt: '2026-12-28T00:00:00.000Z' };

function factory(adopted?: unknown) {
  const wakes: Array<Record<string, any>> = [];
  const sessions = new MemorySessionStore();
  const session = sessions.create('user:pat', { accessToken: 't', clientId: 'c', tokenEndpoint: 'http://f.test/token', resource: 'x' });
  const fetchFake = (async (url: string | URL, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/skills')) return adopted ? Response.json({ adopted }) : Response.json({}, { status: 404 });
    if (!path.endsWith('/wake')) return Response.json({}, { status: 404 });
    wakes.push(wokenWith(JSON.parse(String(init!.body)).input));
    return Response.json({ runId: 'run-1', state: 'STARTING' }, { status: 202 });
  }) as typeof fetch;
  const registry = new InMemoryProductRegistry();
  const ownership = new RepoOwnership();
  const common = { factoryUrl: 'http://f.test', sessions, fetch: fetchFake, findInstalled: false };
  return {
    wakes, registry, ownership, auth: { principal: 'user:pat', sessionId: session.id },
    flo: new FactoryFlowRunner({ ...common, flowAgentId: 'acme-flow', registry, ownership, mapData: () => ({ kind: 'epic-map' }) }),
    archie: new FactoryArchieRunner({ ...common, archieAgentId: 'acme-archie', env: { BCL_INTENT_MAP_UPDATE: 'off' } }),
  };
}

const MAPS = { id: 'intent-map', version: '3.0.0' };
const PRODUCT = { productId: 'shop', name: 'Shop', kind: 'existing', repos: ['example-org/shop'], techLead: 'user:pat', pm: 'user:pat', createdAt: '' } as unknown as Product;

/** Every message, by the event it is about. */
async function everyMessage(): Promise<Array<{ event: string; agent: string; message: string }>> {
  const f = factory();
  const start = async (p: Record<string, unknown>, proveOwnership = false) => {
    const product = await f.registry.register({ techLead: 'user:pat', pm: 'user:pat', ...p } as never);
    Object.assign(product, p.extra);
    for (const repo of product.reposToProve ?? []) f.ownership.issue(product.productId, repo, 'user:pat');
    await f.flo.start({ product, authorization: f.auth, defaults: DEFAULTS as never, ...(proveOwnership ? { proveOwnership } : {}) });
  };
  await start({ name: 'New One', kind: 'new', repos: [] });
  await start({ name: 'Old One', kind: 'existing', repos: ['example-org/one'] });
  await start({ name: 'Shop', kind: 'existing', repos: ['example-org/shop'], extra: { branchProtectionYes: yes, repoOwnership: proof } });
  await start({ name: 'Asked', kind: 'existing', repos: ['example-org/asked'], extra: { repos: [], reposToProve: ['example-org/asked'] } }, true);
  await start({ name: 'Asked Too', kind: 'existing', repos: ['example-org/too'], extra: { repos: [], reposToProve: ['example-org/too'], branchProtectionYes: { ...yes, repo: 'example-org/too' } } }, true);
  await f.flo.takeOverApprovedMap({ product: PRODUCT, mapId: 'epic-1', revision: 1, authorization: f.auth } as never);
  await f.flo.demoChanged({ product: PRODUCT, change: { id: 'c1', map: 'epic-1', demo: 'list', change: 'signed-off', note: 'Looks good.' }, authorization: f.auth } as never);
  await f.archie.start({ product: PRODUCT, prd: 'A shop.', authorization: f.auth });
  await f.archie.startRevision({ product: PRODUCT, mapId: 'epic-1', revision: 1, map: { kind: 'epic-map' }, comments: [{ author: 'user:dee', target: { kind: 'demo', id: 'd1' }, text: 'Show the count.' }], authorization: f.auth });
  assert.equal(f.wakes.length, 9, 'each start woke its agent');
  assert.deepEqual([1, 2, 3, 4].map((i) => ['branchCheck', 'branchProtection', 'repoAccess', 'fleetWorkflows'].filter((k) => f.wakes[i]![k])),
    [['branchCheck', 'fleetWorkflows'], ['branchProtection', 'fleetWorkflows'], ['branchCheck', 'repoAccess', 'fleetWorkflows'], ['branchProtection', 'repoAccess', 'fleetWorkflows']], 'the data says which cases');
  const out = f.wakes.map((w) => ({ event: String(w.event.type), agent: ['prd-submitted', 'map-comments-sent'].includes(w.event.type) ? 'archie' : 'flow', message: String(w.message) }));

  let body = '';
  const was = globalThis.fetch;
  globalThis.fetch = (async (_: unknown, init: RequestInit) => { body = String(init.body); return Response.json({}, { status: 202 }); }) as typeof fetch;
  try { await wakeThanos({ product: 'shop', environment: 'test', reason: 'boom' } as never, { THANOS_WAKE_URL: 'https://f.test', THANOS_WAKE_AGENT: 'acme-thanos', THANOS_WAKE_SECRET: 'not-a-real-one' }); }
  finally { globalThis.fetch = was; }
  // The event is in the message, so its type is read from there, as Thanos reads it.
  const sent = (json: string) => {
    const [message, event] = JSON.parse(json).message.split(' The event: ');
    out.push({ event: JSON.parse(event).type, agent: 'thanos', message });
  };
  sent(body);
  const shell = wakeCommand({ done: '/tmp/done', stage: 'build', build: 'b1', product: 'shop', environment: 'test' });
  sent(execFileSync('sh', ['-c', `${shell.match(/^(?:at|body)=.*$/gm)!.join('\n')}\nprintf %s "$body"`], { encoding: 'utf8' }));
  return out;
}

test('every message is a short event: no tool call, no steps, no answer format', async () => {
  for (const { event, message } of await everyMessage()) {
    assert.ok(message.length <= 300, `${event}: ${message.length} characters`);
    assert.doesNotMatch(message, /[a-z]+_[a-z_]+/, `${event} names no tool or field: ${message}`);
    assert.doesNotMatch(message, /[{}<>`]|json/i, `${event} holds no format: ${message}`);
    assert.doesNotMatch(message, /\b(then|first|never|must|exactly|do not|instructions?|call|final answer|reply)\b/i, `${event} holds no steps: ${message}`);
  }
});

test('what the message leaves out is in the agent\'s rules, in the same answer it reads first', async () => {
  for (const { event, agent } of await everyMessage()) {
    const said = execFileSync('python3', ['-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import rules; print(rules.sheet({"agent": sys.argv[2], "event": sys.argv[3]}, {}))', fileURLToPath(new URL('skills/rules', root)), agent, event], { encoding: 'utf8' });
    assert.match(said, new RegExp(`^## portal-wakes\\.md: ${event} \\[agent\\]$`, 'm'), `${agent} ${event}`);
    if (agent === 'archie') assert.match(said, /\{"intentMap": \{"initiative": .*"epics": /);
  }
});

test('an agent with older skills is not started, and the page says what to do; a factory that does not say its versions stops nobody', async () => {
  for (const [adopted, starts] of [
    [[{ id: 'rules', version: '0.4.6' }, { id: 'onboard-product', version: '9.0.0' }, { id: 'flow-ops', version: '9.0.0' }, { id: 'plan-ops', version: '9.0.0' }, MAPS], false],
    [[{ skillId: 'rules', version: '0.4.10' }, { skillId: 'onboard-product', version: '0.10.0' }, { skillId: 'flow-ops', version: '0.10.0' }, { skillId: 'plan-ops', version: '0.10.0' }, MAPS], true],
    [[{ id: 'rules' }, MAPS], true],
    [undefined, true],
  ] as const) {
    const f = factory(adopted);
    const go = await f.flo.takeOverApprovedMap({ product: PRODUCT, mapId: 'epic-1', revision: 1, authorization: f.auth } as never);
    const prd = await f.archie.start({ product: PRODUCT, prd: 'A shop.', authorization: f.auth });
    const said = Boolean(adopted?.every((r) => 'version' in r));
    assert.equal(prd.skillsUnread, starts && !said ? true : undefined, 'the run keeps that its versions were not said');
    assert.equal(skillsUnread('flow', adopted as never), !said);
    assert.equal(f.wakes.length, starts ? 2 : 0);
    if (starts) continue;
    assert.equal(go.failure, 'Flo has older skills than this portal works with: rules 0.4.6 (needs 0.4.9). A factory admin runs factory fleet upgrade and approves the new versions; then tell Flo to go.');
    assert.match(prd.failure!, /^Archie has older skills .*; then submit the PRD again\.$/);
  }
});

test('a go also looks at Archie, whom Flo wakes first', async () => {
  const f = factory([{ id: 'rules', version: '9.0.0' }, { id: 'onboard-product', version: '9.0.0' }, { id: 'flow-ops', version: '9.0.0' }, { id: 'plan-ops', version: '0.2.7' }, MAPS]);
  const go = await f.flo.takeOverApprovedMap({ product: PRODUCT, mapId: 'epic-1', revision: 1, authorization: f.auth } as never);
  assert.match(go.failure!, /^Archie has older skills than this portal works with: plan-ops 0\.2\.7 \(needs 0\.3\.0\)\..*then tell Flo to go\.$/);
  assert.equal(f.wakes.length, 0);
});

test('the versions the portal asks for are ones this fleet ships', () => {
  for (const needed of [...Object.values(NEEDED_SKILLS), ...Object.values(CHAT_SKILLS), BOARD_SKILLS]) for (const [id, v] of Object.entries(needed)) {
    const shipped = /^version: (\S+)/m.exec(read(`skills/${id}/skill.yaml`))![1]!;
    assert.equal(olderVersion(shipped, v), false, `${id} ${shipped} is older than ${v}: raise its version`);
  }
});
