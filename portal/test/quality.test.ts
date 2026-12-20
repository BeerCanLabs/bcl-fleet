import { hashTicketText } from '../../skills/review/src/ticket.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseFrontMatter, type EpicContext } from '../src/dor/validate.ts';
import { parseEpicMap } from '../src/epicmap/validate.ts';
import { resolveConfig } from '../src/config/schema.ts';
import { checkStories } from '../src/quality/loop.ts';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';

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

    const a = (await (await fetch(base + '/api/products/widget-shop/ready', {
      method: 'POST',
      body: JSON.stringify(payload(storySignedOnlyByPo())),
    })).json()) as { ready: boolean; stories: Array<{ ready: boolean; errors: string[] }> };
    assert.equal(a.ready, false);
    assert.ok(a.stories[0]?.errors.some((e) => e.includes('tech_lead')));

    const b = (await (await fetch(base + '/api/products/solo-shop/ready', {
      method: 'POST',
      body: JSON.stringify(payload(story)),
    })).json()) as { ready: boolean };
    assert.equal(b.ready, true);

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
