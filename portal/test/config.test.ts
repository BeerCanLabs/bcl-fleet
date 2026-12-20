import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS, effectiveThreshold, minJurorReviews, resolveConfig, uxDesignerEnabled, validateConfig } from '../src/config/schema.ts';
import { ConfigResolver, FileConfigStore, InMemoryConfigStore, InMemoryLastResolvedLog, type ConfigStore } from '../src/config/store.ts';

test('defaults are valid and match process/tunables.md headline values', () => {
  assert.deepEqual(validateConfig(DEFAULTS), []);
  assert.equal(DEFAULTS.review.juror_count, 3);
  assert.equal(DEFAULTS.review.max_retry_loops, 3);
  assert.equal(DEFAULTS.review.diff_split_limit_bytes, 60_000);
  assert.equal(DEFAULTS.phase.duration_hours, null);
  assert.equal(DEFAULTS.phase.budget_usd, null);
  assert.equal(DEFAULTS.fleet.uxDesigner, null);
  assert.equal(DEFAULTS.recovery.products_per_run, 1);
  assert.equal(DEFAULTS.recovery.prs_per_repo, 20);
});

test('overrides merge onto defaults; arrays replace', () => {
  const c = resolveConfig({ review: { juror_count: 0 }, dor: { signers: [{ role: 'lead', lenses: ['product', 'design', 'architecture', 'security', 'testability'], min: 1 }] } });
  assert.equal(c.review.juror_count, 0);
  assert.equal(c.review.max_retry_loops, 3);
  assert.equal(c.dor.signers.length, 1);
  assert.deepEqual(validateConfig(c), []);
});

test('rejects bad values, nit thresholds, uncovered lenses, unknown keys', () => {
  const c = resolveConfig({ review: { juror_count: 9, keep_threshold: { blocker: 1, bug: 2, nit: 1 } as never }, dor: { signers: [{ role: 'po', lenses: ['product'], min: 1 }] } } as never);
  const errs = validateConfig(c).join('\n');
  assert.match(errs, /juror_count/);
  assert.match(errs, /nits never block/);
  assert.match(errs, /does not cover lens security/);
  assert.match(validateConfig(resolveConfig({ bogus: 1 } as never)).join(), /unknown key bogus/);
});

test('min juror reviews never shrinks the panel', () => {
  assert.equal(minJurorReviews(DEFAULTS), 3);
  assert.equal(minJurorReviews(resolveConfig({ review: { dial: 'strict' } })), 3);
  assert.equal(minJurorReviews(resolveConfig({ review: { juror_count: 0 } })), 0);
  assert.equal(minJurorReviews(resolveConfig({ review: { min_juror_reviews: 2 } })), 3);
});

test('store versions configs and refuses secrets', async () => {
  const s = new InMemoryConfigStore();
  const v1 = await s.put('widget-shop', { review: { juror_count: 1, keep_threshold: { blocker: 1, bug: 1 } } }, 'pm');
  const v2 = await s.put('widget-shop', { phase: { duration_hours: 8 } }, 'pm');
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.equal((await s.history('widget-shop')).length, 2);
  await assert.rejects(s.put('widget-shop', { dor: { template: 'ghp_' + 'a'.repeat(36) } }, 'pm'), /secret_rejected/);
  await assert.rejects(s.put('widget-shop', { review: { max_retry_loops: 0 } }, 'pm'), /config_invalid/);
});

test('file store persists across instances', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portal-'));
  try {
    await new FileConfigStore(dir).put('widget-shop', { phase: { budget_usd: 25 } }, 'pm');
    const latest = await new FileConfigStore(dir).latest('widget-shop');
    assert.equal(latest?.overrides.phase?.budget_usd, 25);
    assert.equal(await new FileConfigStore(dir).latest('__defaults__'), null);
  } finally { await rm(dir, { recursive: true }); }
});

test('resolver falls back to last resolved config when portal is down, never to defaults', async () => {
  const store = new InMemoryConfigStore();
  await store.put('widget-shop', { review: { juror_count: 5 } }, 'pm');
  const log = new InMemoryLastResolvedLog();
  const up = await new ConfigResolver(store, log).resolve('widget-shop');
  assert.equal(up.source, 'portal');
  assert.equal(up.version, 1);
  const down: ConfigStore = { latest: async () => { throw new Error('ECONNREFUSED'); }, put: async () => { throw new Error('x'); }, history: async () => [] };
  const fb = await new ConfigResolver(down, log).resolve('widget-shop');
  assert.equal(fb.source, 'last-resolved');
  assert.equal(fb.config.review.juror_count, 5);
  await assert.rejects(new ConfigResolver(down, new InMemoryLastResolvedLog()).resolve('widget-shop'), /config_unavailable/);
});

test('thresholds clamp to juror reviews received', () => {
  const c = resolveConfig({ review: { juror_count: 1 } });
  assert.deepEqual(validateConfig(c), []);
  assert.equal(effectiveThreshold(c, 'bug', 1), 1);
  assert.equal(effectiveThreshold(DEFAULTS, 'bug', 3), 2);
  assert.equal(effectiveThreshold(DEFAULTS, 'bug', 2), 2);
});

test('rejects a stale review.fast_path key', () => {
  const errs = validateConfig(resolveConfig({ review: { fast_path: 'risk_based' } } as never)).join('\n');
  assert.match(errs, /unknown key review.fast_path/);
});

test('deploy defaults to enabled on devspace; disabling deploy is valid', () => {
  assert.equal(DEFAULTS.deploy.enabled, true);
  assert.equal(DEFAULTS.deploy.environment, 'devspace');
  const off = resolveConfig({ deploy: { enabled: false } });
  assert.equal(off.deploy.enabled, false);
  assert.equal(off.deploy.environment, 'devspace');
  assert.deepEqual(validateConfig(off), []);
  assert.deepEqual(validateConfig(resolveConfig({ deploy: { environment: 'devspace' } })), []);
});

test('deploy.environment must be a lowercase slug; stale require_dev_deploy is rejected', () => {
  const bad = (env: string) => validateConfig(resolveConfig({ deploy: { environment: env } })).join('\n');
  assert.match(bad(''), /deploy.environment/);
  assert.match(bad('DevSpace'), /deploy.environment/);
  assert.match(bad('dev space'), /deploy.environment/);
  assert.match(bad('/prod'), /deploy.environment/);
  const stale = validateConfig(resolveConfig({ dod: { require_dev_deploy: false } } as never)).join('\n');
  assert.match(stale, /unknown key dod/);
});

test('rejects a stale review.dial of docs', () => {
  const errs = validateConfig(resolveConfig({ review: { dial: 'docs' } } as never)).join('\n');
  assert.match(errs, /stale/);
  assert.match(errs, /docs-only/);
});

test('phase.duration_hours has no default; a time box is optional and still ranged when set', () => {
  assert.equal(DEFAULTS.phase.duration_hours, null);
  assert.deepEqual(validateConfig(resolveConfig({ phase: { duration_hours: null } })), []);
  assert.deepEqual(validateConfig(resolveConfig({ phase: { duration_hours: 8 } })), []);
  assert.deepEqual(validateConfig(resolveConfig({ phase: { duration_hours: 1 } })), []);
  assert.deepEqual(validateConfig(resolveConfig({ phase: { duration_hours: 40 } })), []);
  const bad = (n: number) => validateConfig(resolveConfig({ phase: { duration_hours: n } })).join('\n');
  assert.match(bad(0), /phase.duration_hours/);
  assert.match(bad(41), /phase.duration_hours/);
  assert.equal(resolveConfig({}).phase.budget_usd, null);
  assert.equal(resolveConfig({ phase: { budget_usd: 25 } }).phase.budget_usd, 25);
  assert.equal(resolveConfig({ phase: { budget_usd: 25 } }).phase.duration_hours, null);
});

test('qa.load defaults match tunables.md and reject an out-of-range error rate', () => {
  assert.equal(DEFAULTS.qa.load.p95_ms, 500);
  assert.equal(DEFAULTS.qa.load.error_rate, 0.01);
  assert.equal(DEFAULTS.qa.load.max_vus, 20);
  assert.deepEqual(DEFAULTS.qa.load.allowed_hosts, []);
  assert.deepEqual(validateConfig(DEFAULTS), []);
  const bad = validateConfig(resolveConfig({ qa: { load: { error_rate: 1.5 } } })).join('\n');
  assert.match(bad, /qa.load.error_rate/);
});

test('the old sprint.* keys are refused with a pointer to phase.*', () => {
  const c = resolveConfig({ sprint: { duration_hours: 8 } } as never);
  const errs = validateConfig(c).join('\n');
  assert.match(errs, /sprint\.\* was renamed phase\.\*/);
});

test('UX Designer is off unless fleet.uxDesigner is configured; model and verdict stay undecided', () => {
  assert.equal(DEFAULTS.fleet.uxDesigner, null);
  assert.equal(uxDesignerEnabled(DEFAULTS), false);
  assert.equal(uxDesignerEnabled(resolveConfig({})), false);
  assert.deepEqual(validateConfig(DEFAULTS), []);

  const on = resolveConfig({ fleet: { uxDesigner: {} } });
  assert.equal(uxDesignerEnabled(on), true);
  assert.equal(on.fleet.uxDesigner?.name, 'UX Designer');
  assert.equal(on.fleet.uxDesigner?.model, null);
  assert.equal(on.fleet.uxDesigner?.verdict, null);
  assert.deepEqual(validateConfig(on), []);

  const named = resolveConfig({ fleet: { uxDesigner: { name: 'Pat' } } });
  assert.equal(named.fleet.uxDesigner?.name, 'Pat');
  assert.equal(named.fleet.uxDesigner?.model, null);
  assert.equal(named.fleet.uxDesigner?.verdict, null);

  const chosen = resolveConfig({ fleet: { uxDesigner: { model: 'example-model', verdict: 'advisory' } } });
  assert.deepEqual(validateConfig(chosen), []);
  assert.equal(chosen.fleet.uxDesigner?.verdict, 'advisory');

  // Integration: #46 spells "on" as `true` or an agent id, so resolveConfig accepts that spelling
  // and turns it into the object form from #49. Values that are neither are still rejected.
  const legacyOn = resolveConfig({ fleet: { uxDesigner: true } } as never);
  assert.equal(uxDesignerEnabled(legacyOn), true);
  assert.equal(legacyOn.fleet.uxDesigner?.name, 'UX Designer');
  assert.deepEqual(validateConfig(legacyOn), []);
  assert.equal(uxDesignerEnabled(resolveConfig({ fleet: { uxDesigner: false } } as never)), false);
  assert.match(validateConfig(resolveConfig({ fleet: { uxDesigner: 3 } } as never)).join('\n'), /fleet.uxDesigner/);
  assert.match(validateConfig(resolveConfig({ fleet: { uxDesigner: { verdict: 'blocking' } } } as never)).join('\n'), /verdict/);
  assert.match(validateConfig(resolveConfig({ fleet: { uxDesigner: { wake: true } } } as never)).join('\n'), /unknown key fleet.uxDesigner.wake/);
});

test('QA tunables default to unset; decided values validate; invented keys fail', () => {
  assert.equal(DEFAULTS.qa.relative_to_review, null);
  assert.equal(DEFAULTS.qa.failure_counts_toward_send_back_limit, null);
  assert.equal(DEFAULTS.qa.model_tier, null);
  assert.deepEqual(validateConfig(DEFAULTS), []);
  assert.deepEqual(validateConfig(resolveConfig({ qa: { relative_to_review: 'before-review', failure_counts_toward_send_back_limit: false, model_tier: 'standard' } })), []);
  assert.match(validateConfig(resolveConfig({ qa: { relative_to_review: 'during-review' } } as never)).join('\n'), /qa.relative_to_review/);
  assert.match(validateConfig(resolveConfig({ qa: { model: 'gpt' } } as never)).join('\n'), /unknown key qa.model/);
});
