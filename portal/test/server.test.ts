import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileConfigStore, InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { signedInAs } from './helpers/signed-in.ts';

const fetch = signedInAs('pm');

async function signInForTeam(base: string, principal: string) {
  const res = await fetch(base + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal, returnTo: '/ui/setup' }),
    redirect: 'manual',
  });
  return { cookie: (res.headers.get('set-cookie') ?? '').split(';')[0]! };
}


test('register, configure, links and checks over HTTP', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    adminSettings: new InMemoryAdminSettingsStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    isAdmin: () => true,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const html = await (await fetch(base + '/')).text();
    assert.doesNotMatch(html, /Cost center/);
    assert.doesNotMatch(html, /Biller/);
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl', pm: 'pm' }) });
    assert.equal(reg.status, 201);
    const out = (await reg.json()) as { installLinks: Array<{ url: string }> };
    assert.equal(out.installLinks.length, 6);
    const bad = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'x' }) });
    assert.equal(bad.status, 400);
    const put = await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', headers: await signInForTeam(base, 'pm'), body: JSON.stringify({ review: { juror_count: 0 } }) });
    assert.equal(put.status, 200);
    const cfg = (await (await fetch(base + '/api/products/widget-shop/config')).json()) as { version: number; resolved: { review: { juror_count: number } } };
    assert.equal(cfg.version, 1);
    assert.equal(cfg.resolved.review.juror_count, 0);
    const secret = await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', headers: await signInForTeam(base, 'pm'), body: JSON.stringify({ dor: { template: 'AKIA' + 'A'.repeat(16) } }) });
    assert.equal(secret.status, 400);
    const checks = (await (await fetch(base + '/api/products/widget-shop/checks')).json()) as Array<{ allGreen: boolean }>;
    assert.equal(checks[0]?.allGreen, false);
    const byRepo = await fetch(base + '/api/repos/example-org/widget-shop');
    assert.equal(byRepo.status, 200);
    const settings = (await byRepo.json()) as { productId: string; version: number; resolved: { review: { juror_count: number } } };
    assert.equal(settings.productId, 'widget-shop');
    assert.equal(settings.version, 1);
    assert.equal(settings.resolved.review.juror_count, 0);
    const missing = await fetch(base + '/api/repos/example-org/other');
    assert.equal(missing.status, 404);
    const linksOff = (await (await fetch(base + '/api/products/widget-shop/install-links')).json()) as Array<{ identity: string }>;
    assert.deepEqual(linksOff.map((l) => l.identity), ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos']);
    const enableUx = await fetch(base + '/api/products/widget-shop/config', { method: 'PUT', headers: await signInForTeam(base, 'pm'), body: JSON.stringify({ fleet: { uxDesigner: {} } }) });
    assert.equal(enableUx.status, 200);
    const linksOn = (await (await fetch(base + '/api/products/widget-shop/install-links')).json()) as Array<{ identity: string }>;
    assert.deepEqual(linksOn.map((l) => l.identity), ['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos', 'uxDesigner']);
  } finally { server.close(); }
});

test('quality settings page, per-product overrides, and the next review round', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const settingsHtml = await (await fetch(base + '/settings')).text();
    assert.match(settingsHtml, /Juror count/);
    assert.match(settingsHtml, /Juror model tier/);
    assert.match(settingsHtml, /Retry loop count/);

    const widget = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl', pm: 'pm' }) });
    const other = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'Other Shop', repos: ['example-org/other-shop'], techLead: 'tl', pm: 'pm' }) });
    assert.equal(widget.status, 201);
    assert.equal(other.status, 201);

    const listed = (await (await fetch(base + '/api/products')).json()) as Array<{ productId: string }>;
    assert.deepEqual(listed.map((p) => p.productId).sort(), ['other-shop', 'widget-shop']);

    const before = await fetch(base + '/api/products/widget-shop/review-rounds', { method: 'POST', body: JSON.stringify({ bytes: 4000 }) });
    assert.equal(before.status, 201);
    const first = (await before.json()) as { juror_count: number; juror_model_tier: string; max_retry_loops: number; config_version: number };
    assert.equal(first.juror_count, 3);
    assert.equal(first.juror_model_tier, 'economy');
    assert.equal(first.max_retry_loops, 5);
    assert.equal(first.config_version, 0);

    const put = await fetch(base + '/api/products/widget-shop/config', {
      method: 'PUT',
      headers: await signInForTeam(base, 'pm'),
      body: JSON.stringify({ review: { juror_count: 5, juror_model_tier: 'premium', max_retry_loops: 7 } }),
    });
    assert.equal(put.status, 200);
    const saved = (await put.json()) as { version: number };
    assert.equal(saved.version, 1);

    const after = await fetch(base + '/api/products/widget-shop/review-rounds', { method: 'POST', body: JSON.stringify({ bytes: 4000 }) });
    const second = (await after.json()) as { juror_count: number; juror_model_tier: string; max_retry_loops: number; config_version: number; plan: { jurors: number } };
    assert.equal(second.juror_count, 5);
    assert.equal(second.juror_model_tier, 'premium');
    assert.equal(second.max_retry_loops, 7);
    assert.equal(second.config_version, 1);
    assert.equal(second.plan.jurors, 5);

    const otherRound = (await (await fetch(base + '/api/products/other-shop/review-rounds', { method: 'POST', body: JSON.stringify({ bytes: 4000 }) })).json()) as {
      juror_count: number; juror_model_tier: string; max_retry_loops: number; config_version: number;
    };
    assert.equal(otherRound.juror_count, 3);
    assert.equal(otherRound.juror_model_tier, 'economy');
    assert.equal(otherRound.max_retry_loops, 5);
    assert.equal(otherRound.config_version, 0);

    const secret = await fetch(base + '/api/products/widget-shop/config', {
      method: 'PUT',
      headers: await signInForTeam(base, 'pm'),
      body: JSON.stringify({ review: { juror_model_tier: 'ghp_' + 'b'.repeat(36) } }),
    });
    assert.equal(secret.status, 400);
    const still = (await (await fetch(base + '/api/products/widget-shop/config')).json()) as { version: number; resolved: { review: { juror_count: number } } };
    assert.equal(still.version, 1);
    assert.equal(still.resolved.review.juror_count, 5);
  } finally { server.close(); }
});

test('registration works with the file config store used by the portal stub', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-settings-'));
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(dir),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(base + '/api/products', { method: 'POST', body: JSON.stringify({ name: 'Widget Shop', repos: ['example-org/widget-shop'], techLead: 'tl', pm: 'pm' }) });
    assert.equal(reg.status, 201);
    const put = await fetch(base + '/api/products/widget-shop/config', {
      method: 'PUT',
      headers: await signInForTeam(base, 'pm'),
      body: JSON.stringify({ review: { juror_count: 4, juror_model_tier: 'standard', max_retry_loops: 5 } }),
    });
    assert.equal(put.status, 200);
    const round = (await (await fetch(base + '/api/products/widget-shop/review-rounds', { method: 'POST', body: JSON.stringify({ bytes: 4000 }) })).json()) as {
      juror_count: number; juror_model_tier: string; max_retry_loops: number; config_version: number;
    };
    assert.equal(round.juror_count, 4);
    assert.equal(round.juror_model_tier, 'standard');
    assert.equal(round.max_retry_loops, 5);
    assert.equal(round.config_version, 1);
  } finally {
    server.close();
    await rm(dir, { recursive: true });
  }
});

test('QA gate API moves a passing result to review and sends a failing result back to Cody', async () => {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const pass = JSON.parse(readFileSync(new URL('../../harness/schemas/examples/qa-result.pass.json', import.meta.url), 'utf8'));
  const fail = JSON.parse(readFileSync(new URL('../../harness/schemas/examples/qa-result.fail.json', import.meta.url), 'utf8'));
  try {
    const passRes = await fetch(base + '/api/qa/gate', { method: 'POST', body: JSON.stringify({ result: pass, attempt_events: [] }) });
    assert.equal(passRes.status, 200);
    const passBody = (await passRes.json()) as { action: string };
    assert.equal(passBody.action, 'move-to-review');

    const failRes = await fetch(base + '/api/qa/gate', { method: 'POST', body: JSON.stringify({ result: fail, attempt_events: [] }) });
    assert.equal(failRes.status, 200);
    const failBody = (await failRes.json()) as { action: string; failing_criteria: Array<{ id: string }> };
    assert.equal(failBody.action, 'send-back-to-cody');
    assert.deepEqual(failBody.failing_criteria.map((c) => c.id), ['AC2']);

    const gate = async (body: unknown) => (await (await fetch(base + '/api/qa/gate', { method: 'POST', body: JSON.stringify(body) })).json()) as { action: string; reason?: string; failed_attempts?: number; why?: string };
    const four = [{ kind: 'review' }, { kind: 'qa', id: 'qa:1:x' }, { kind: 'juror' }, { kind: 'comment', team: true }, { kind: 'review' }];
    const stopped = await gate({ result: fail, attempt_events: four });
    assert.deepEqual([stopped.action, stopped.failed_attempts], ['stop-story', 5], 'the fifth failed attempt of any kind');
    assert.match((stopped as { limit_note?: string }).limit_note!, /default limit of 5/);
    assert.match(stopped.why!, /2 review send-backs, 2 QA failures, 1 juror error/);
    const five = [...four, { kind: 'qa', id: `qa:${fail.pr}:${fail.head_sha}` }];
    assert.equal((await gate({ result: fail, attempt_events: five })).failed_attempts, 5, 'this failure counts once');
    assert.equal((await gate({ result: pass, attempt_events: five })).reason, 'story_stopped');
    assert.equal((await gate({ result: pass, attempt_events: [...five, { kind: 'comment', team: false }] })).reason, 'story_stopped', 'a comment from outside the team changes nothing');
    assert.equal((await gate({ result: pass, attempt_events: [...five, { kind: 'comment', team: true }] })).action, 'move-to-review');
    for (const uncounted of [{ result: fail }, { result: pass }, { result: fail, attempt_events: [{ kind: 'other' }] }, { result: fail, attempt_events: 4 }]) {
      assert.equal((await gate(uncounted)).reason, 'attempts_not_counted', 'nothing is decided without the count');
    }

    const hold = await fetch(base + '/api/qa/gate', { method: 'POST', body: JSON.stringify({ result: { schema: 'qa-result' } }) });
    assert.equal(hold.status, 400);
    assert.equal(((await hold.json()) as { action: string }).action, 'hold');
  } finally { server.close(); }
});
