// What Archie's tools write is Ready (skills/plan-ops: plan_ops_save_epic and plan_ops_save_stories). The real tools run
// against a stand-in GitHub and a real portal; then the saved texts go through the portal's Ready check. Nobody signs anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { DraftStore } from '../src/intake/drafts.ts';
import { MapLockStore } from '../src/maps/lock.ts';
import { MapRevisionStore } from '../src/maps/revisions.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { signedInAs } from './helpers/signed-in.ts';

const REV = 'rev-test-credential-0123456789abcdef';
const ARCHIE = 'archie-test-credential-0123456789abcdef';

interface Demo { id: string; demo: number; phase: number; lane_id: string }
/** The example map with ten demos, as Archie draws it before the epic has an issue. */
function tenDemos() {
  const map = JSON.parse(readFileSync(new URL('../../skills/intent-map/examples/webhook-delivery.json', import.meta.url), 'utf8')) as { epic: { number?: number }; demos: Demo[]; phases: Array<{ phase: number }> };
  delete map.epic.number;
  // Four more like the first, in its phase. The numbers follow the phases.
  const more = Array.from({ length: 10 - map.demos.length }, (_, i) => ({ ...structuredClone(map.demos[0]!), id: `more-${i + 1}` }));
  map.demos = [...map.demos, ...more].sort((a, b) => a.phase - b.phase).map((d, i) => ({ ...d, demo: i + 1 }));
  return map;
}

const TOOLS = `
import copy, json, sys, urllib.request, urllib.error
given = json.load(sys.stdin)
sys.path.insert(0, given["skill"])
from unittest import mock
import fleet_portal, issue_docs, plan_ops
from tests.fake_hub import ARCHIE, REPO, Hub, call
def portal(method, path, body=None):
    req = urllib.request.Request(given["base"] + path, method=method, headers={"Authorization": "Bearer " + given["token"]})
    try:
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        return err.code, json.loads(err.read())
back, front = issue_docs.STORY_EXAMPLE
ids = {"product_id": "widget-shop", "map": "epic-104"}
stories = []
for n, demo in enumerate(d["id"] for d in given["map"]["demos"]):
    one = copy.deepcopy(front if n % 2 else back)
    one.update(key=demo, title="Story %s: a \\"quoted\\" title # with a colon" % demo, after=[])
    if n % 2:
        one["api_contract"]["defined_by"] = given["map"]["demos"][n - 1]["id"]
    stories.append(one)
hub = Hub(ARCHIE)
with mock.patch.object(fleet_portal, "call", portal):
    epic = call(hub, plan_ops.tools, "plan_ops_save_epic", repo=REPO, content=issue_docs.EPIC_EXAMPLE, **ids)
    hub.files["docs/epic-maps/epic-%d.json" % epic["number"]] = json.dumps(given["map"])
    # The tenth write gets no answer, so the first call stops in the middle and the same call goes on.
    send, count = hub.send, [0]
    def failing(*args):
        count[0] += 1
        hub.dropped = count[0] == 10
        return send(*args)
    hub.send = failing
    first = call(hub, plan_ops.tools, "plan_ops_save_stories", repo=REPO, epic=epic["number"], stories=stories[::-1], **ids)
    hub.send = send
    saved = call(hub, plan_ops.tools, "plan_ops_save_stories", repo=REPO, epic=epic["number"], stories=stories[::-1], **ids)
print(json.dumps({"epic": epic, "first": first, "saved": saved, "issues": {n: i["body"] for n, i in hub.issues.items()}}))
`;

interface Said {
  epic: { number: number; error?: string; reason?: string }; first: { ok: boolean };
  saved: { ok: boolean; reason?: string; stories: Array<{ key: string; number: number }>; demos_without_stories: string[] }; issues: Record<string, string>;
}

function archie(base: string, map: unknown): Promise<Said> {
  return new Promise((done, fail) => {
    const child = spawn('python3', ['-B', '-c', TOOLS], { stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000 });
    let said = '', wrong = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { said += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { wrong += d; });
    child.stdin.end(JSON.stringify({ skill: fileURLToPath(new URL('../../skills/plan-ops', import.meta.url)), base, token: ARCHIE, map }));
    child.on('close', () => { if (said) done(JSON.parse(said) as Said); else fail(new Error(wrong)); });
  });
}

test('the stories of a map with ten demos are Ready as Archie\'s tools saved them, also after a failure in the middle', async () => {
  const map = tenDemos();
  const drafts = new DraftStore();
  const server = createPortal({
    registry: new InMemoryProductRegistry(), drafts, locks: new MapLockStore({}), revisions: new MapRevisionStore({}), configs: new InMemoryConfigStore(), apps: [], inspector: unconfiguredInspector,
    actor: () => 'tester', agentCredentials: new AgentCredentials(`rev=${REV}\narchie=${ARCHIE}`),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetch = signedInAs('pat.po');
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  try {
    assert.equal((await post('/api/products', { name: 'Widget Shop', repos: ['example/widget'], techLead: 'tl.lee', pm: 'pat.po', team: [{ id: 'pat.po', role: 'product_owner' }, { id: 'tl.lee', role: 'tech_lead' }] })).status, 201);
    drafts.publishFromArchie({ productId: 'widget-shop', sessionId: 's', actor: 'archie', prdTitle: 'PRD', runId: 'r', initiative: null, epics: [{ epicNumber: 104, json: map }] } as never);
    assert.equal((await post('/api/products/widget-shop/maps/epic-104/approve', {})).status, 201);

    const { epic, first, saved, issues } = await archie(base, map);
    assert.equal(epic.error, undefined, epic.reason);
    assert.equal(first.ok, false, 'the first call stopped in the middle');
    assert.equal(saved.ok, true, saved.reason);
    assert.deepEqual([saved.stories.length, saved.demos_without_stories, Object.keys(issues).length], [10, [], 12]);

    const epicMd = issues[epic.number]!;
    const check = async () => {
      const { status, body } = await post('/api/products/widget-shop/ready', { stories: saved.stories.map((s) => ({ markdown: issues[s.number]!, epic: epicMd, map })) });
      assert.equal(status, 200, JSON.stringify(body));
      return (body as unknown as { stories: Array<{ ready: boolean; errors: string[]; unverified: string[] }> }).stories;
    };
    for (const s of await check()) assert.equal(s.ready, false, 'not before Rev reviewed the epic');
    assert.equal((await globalThis.fetch(`${base}/api/products/widget-shop/epic-reviews/${epic.number}`, {
      method: 'PUT', headers: { authorization: `Bearer ${REV}` }, body: JSON.stringify({ outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd) }),
    })).status, 200);
    for (const [n, s] of (await check()).entries()) assert.deepEqual([s.errors, s.unverified, s.ready], [[], [], true], saved.stories[n]!.key);
  } finally { server.close(); }
});
