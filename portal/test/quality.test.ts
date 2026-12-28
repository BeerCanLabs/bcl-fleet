import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseFrontMatter, type EpicContext } from '../src/dor/validate.ts';
import { parseEpicMap } from '../src/epicmap/validate.ts';
import { resolveConfig } from '../src/config/schema.ts';
import { checkStories } from '../src/quality/loop.ts';
import { AgentCredentials } from '../src/agent-credential.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pat.po');
const revToken = 'rev-test-credential-0123456789abcdef';

async function signInForTeam(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  return { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
}


const example = readFileSync(new URL('../../process/templates/examples/story.example.md', import.meta.url), 'utf8');
const epicMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const mapYaml = readFileSync(new URL('../../process/templates/examples/epic-map-40.yaml', import.meta.url), 'utf8');

const team = [
  { id: 'pat.po', role: 'product_owner' },
  { id: 'tl.lee', role: 'tech_lead' },
];

const epicCtx = (): EpicContext => ({
  epic: parseFrontMatter(epicMd),
  map: parseEpicMap(mapYaml),
  approval: { label: 'epic-map:approved', approved_version: 1 },
  epic_markdown: epicMd,
  // #79: an epic is Ready only after a clean Rev review of its current text.
  review: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
});

const productA = {
  productId: 'widget-shop',
  config: resolveConfig({}),
  team,
};

const productB = {
  productId: 'widget-shop',
  config: resolveConfig({
    dor: {
      signers: [{ role: 'product_owner', lenses: ['product', 'design', 'architecture', 'security', 'testability'], min: 1 }],
    },
  }),
  team,
};

function storySignedOnlyByPo(): string {
  return example.replace(
    /signatures:[\s\S]*?(?=\n---)/,
    `signatures:
  - role: product_owner
    signer: pat.po
    lenses: [product, design, architecture, security, testability]
    version: 2
    signed_at: "2026-12-06T20:10:00Z"
`,
  );
}

test('the quality loop checks each story against the product Ready rules', () => {
  const ready = example;
  const notReady = example.replace(/goal: .*/, 'goal: x');
  const results = checkStories(
    [
      { markdown: ready, ctx: epicCtx() },
      { markdown: notReady, ctx: epicCtx() },
    ],
    productA,
  );
  assert.equal(results.length, 2);
  assert.equal(results[0]?.ready, true);
  assert.equal(results[1]?.ready, false);
  assert.equal(results[0]?.productId, 'widget-shop');
});

test('two products with different Ready rules apply their own rules to the same story', () => {
  const story = storySignedOnlyByPo();
  const a = checkStories([{ markdown: story, ctx: epicCtx() }], productA)[0]!;
  const b = checkStories([{ markdown: story, ctx: epicCtx() }], productB)[0]!;
  assert.equal(a.ready, false);
  assert.ok(a.errors.some((e) => e.includes('tech_lead')));
  assert.equal(b.ready, true);
  assert.deepEqual(b.errors, []);
});

test('a product with no custom Ready rule uses the default signers', () => {
  const r = checkStories([{ markdown: example, ctx: epicCtx() }], productA)[0]!;
  assert.equal(r.ready, true);
});

test('Ready signatures use the same identity rules as grooming approvals', () => {
  const outsider = example.replaceAll('pat.po', 'rando.person');
  const outsiderResult = checkStories([{ markdown: outsider, ctx: epicCtx() }], productA)[0]!;
  assert.equal(outsiderResult.ready, false);
  assert.ok(outsiderResult.warnings.some((w) => w.includes('not on the product team')));

  const wrongRole = example.replace(
    /role: tech_lead\n    signer: tl.lee/,
    'role: product_owner\n    signer: tl.lee',
  );
  const wrongRoleResult = checkStories([{ markdown: wrongRole, ctx: epicCtx() }], productA)[0]!;
  assert.equal(wrongRoleResult.ready, false);
  assert.ok(wrongRoleResult.warnings.some((w) => w.includes('holds tech_lead')));

  const stale = example.replace(/version: 2\n    signed_at/g, 'version: 1\n    signed_at');
  const staleResult = checkStories([{ markdown: stale, ctx: epicCtx() }], productA)[0]!;
  assert.equal(staleResult.ready, false);
  assert.ok(staleResult.warnings.some((w) => w.includes('version 1')));

  const agent = example.replaceAll('pat.po', 'flow[bot]');
  const agentResult = checkStories([{ markdown: agent, ctx: epicCtx() }], productA)[0]!;
  assert.equal(agentResult.ready, false);
  assert.ok(agentResult.warnings.some((w) => w.includes('agent identities never approve')));
});

test('Ready checks fail closed without a product team', () => {
  const r = checkStories([{ markdown: example, ctx: epicCtx() }], { ...productA, team: [] })[0]!;
  assert.equal(r.ready, false);
  assert.ok(r.errors.some((e) => e.includes('fail closed')));
});

test('API: quality loop applies each product Ready rules', async () => {
  const registry = new InMemoryProductRegistry();
  const configs = new InMemoryConfigStore();
  const server = createPortal({
    registry,
    configs,
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    agentCredentials: new AgentCredentials(`rev=${revToken}`),
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const regA = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Widget Shop',
        repos: ['example-org/widget-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    assert.equal(regA.status, 201);

    const regB = await fetch(base + '/api/products', {
      method: 'POST',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        name: 'Solo Shop',
        repos: ['example-org/solo-shop'],
        techLead: 'tl.lee',
        pm: 'pat.po',
        team,
      }),
    });
    assert.equal(regB.status, 201);
    const put = await fetch(base + '/api/products/solo-shop/config', {
      method: 'PUT',
      headers: await signInForTeam(base, 'pat.po'),
      body: JSON.stringify({
        dor: {
          signers: [{ role: 'product_owner', lenses: ['product', 'design', 'architecture', 'security', 'testability'], min: 1 }],
        },
      }),
    });
    assert.equal(put.status, 200);

    const story = storySignedOnlyByPo().replace('product: widget-shop', 'product: solo-shop').replace('repos: [example-org/widget-shop]', 'repos: [example-org/solo-shop]');
    const payload = (markdown: string) => ({
      stories: [{
        markdown,
        epic: epicMd,
        map: mapYaml,
        mapLabel: 'epic-map:approved',
        mapApprovedVersion: 1,
        epicReview: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' },
      }],
    });

    type Ready = { ready: boolean; verified: boolean; stories: Array<{ ready: boolean; errors: string[]; unverified: string[]; ready_if_claims_hold: boolean }> };
    const check = async (productId: string, body: unknown) => {
      const res = await fetch(base + `/api/products/${productId}/ready`, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return await res.json() as Ready;
    };

    // The request says the map is approved, Rev reviewed the epic and people signed. The portal has no record of any
    // of it, so the story is not ready and each claim is named.
    const claimed = await check('solo-shop', payload(story));
    assert.equal(claimed.ready, false);
    assert.equal(claimed.verified, false);
    assert.equal(claimed.stories[0]?.ready, false);
    assert.equal(claimed.stories[0]?.ready_if_claims_hold, true);
    assert.equal(claimed.stories[0]?.unverified.length, 3);
    assert.match(claimed.stories[0]!.unverified.join('\n'), /map approval[\s\S]*epic review[\s\S]*signature by pat\.po as product_owner/);

    // The same decisions, taken in the portal by the people and by Rev.
    const approve = async (productId: string, id: string, version: number, principal: string, content: string) => {
      const headers = await signInForTeam(base, principal);
      const item = await fetch(base + `/api/products/${productId}/items/${id}`, { headers });
      if (item.status === 404) assert.equal((await fetch(base + `/api/products/${productId}/items`, { method: 'POST', headers, body: JSON.stringify({ id, version, content }) })).status, 201);
      assert.equal((await fetch(base + `/api/products/${productId}/items/${id}/approvals`, { method: 'POST', headers, body: JSON.stringify({ version }) })).status, 201);
    };
    for (const productId of ['widget-shop', 'solo-shop']) {
      const review = await globalThis.fetch(base + `/api/products/${productId}/epic-reviews/40`, {
        method: 'PUT', headers: { authorization: `Bearer ${revToken}` }, body: JSON.stringify({ outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd) }),
      });
      assert.equal(review.status, 200);
      await approve(productId, 'map-40', 1, 'pat.po', mapYaml);
      await approve(productId, 'story-42', 2, 'pat.po', productId === 'solo-shop' ? story : example);
    }

    const a = await check('widget-shop', payload(storySignedOnlyByPo()));
    assert.equal(a.ready, false);
    assert.ok(a.stories[0]?.errors.some((e) => e.includes('tech_lead')));

    const b = await check('solo-shop', payload(story));
    assert.deepEqual(b.stories[0]?.errors, []);
    assert.equal(b.ready, true);
    assert.equal(b.verified, true);

    // The tech lead's name is in the document, but the tech lead has not approved in the portal yet.
    const early = await check('widget-shop', payload(example));
    assert.equal(early.ready, false);
    assert.match(early.stories[0]!.unverified.join('\n'), /signature by tl\.lee as tech_lead/);
    await approve('widget-shop', 'story-42', 2, 'tl.lee', example);

    // The same names and versions on a story or a map that says something else: nobody approved that.
    const edited = await check('widget-shop', payload(example.replace('size_hours: 3', 'size_hours: 4')));
    assert.equal(edited.ready, false);
    assert.match(edited.stories[0]!.unverified.join('\n'), /signature by pat\.po[\s\S]*signature by tl\.lee/);
    const otherMap = payload(example);
    otherMap.stories[0]!.map = mapYaml.replace(/working: .*/, 'working: "Something nobody agreed to show at the end"');
    assert.notEqual(otherMap.stories[0]!.map, mapYaml);
    const changedMap = await check('widget-shop', otherMap);
    assert.equal(changedMap.ready, false);
    assert.match(changedMap.stories[0]!.unverified.join('\n'), /map approval/);

    const both = (await (await fetch(base + '/api/products/widget-shop/ready', {
      method: 'POST',
      body: JSON.stringify({
        stories: [
          { markdown: example, epic: epicMd, map: mapYaml, mapLabel: 'epic-map:approved', mapApprovedVersion: 1, epicReview: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' } },
          { markdown: storySignedOnlyByPo(), epic: epicMd, map: mapYaml, mapLabel: 'epic-map:approved', mapApprovedVersion: 1, epicReview: { outcome: 'pass_to_approval', text_sha256: hashTicketText(epicMd), author: 'rev' } },
        ],
      }),
    })).json()) as { ready: boolean; stories: Array<{ ready: boolean }> };
    assert.equal(both.stories.length, 2);
    assert.equal(both.stories[0]?.ready, true);
    assert.equal(both.stories[1]?.ready, false);
    assert.equal(both.ready, false);
  } finally { server.close(); }
});
