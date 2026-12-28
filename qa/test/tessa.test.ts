import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPreview } from '../src/preview.ts';
import { flowQaStory } from '../src/flow.ts';
import { runDemo } from '../src/demo.ts';
import { LOAD_DEFAULTS } from '../../portal/src/qa-load/defaults.ts';

const sha = 'ffffffffffffffffffffffffffffffffffffffff';
// The same three load checks and thresholds as the defaults, over one second each. The first test below keeps the
// real profile (2, 5 and 8 seconds); these keep the other two from waiting it out again.
const shortLoad = {
  ...LOAD_DEFAULTS,
  smoke: { ...LOAD_DEFAULTS.smoke, duration_seconds: 1 },
  load: { ...LOAD_DEFAULTS.load, duration_seconds: 1 },
  performance: { ...LOAD_DEFAULTS.performance, duration_seconds: 1 },
};
const passStory = readFileSync(new URL('../fixtures/story-gating.md', import.meta.url), 'utf8');
const failStory = readFileSync(new URL('../fixtures/story-gating-fail.md', import.meta.url), 'utf8');
const previewDir = fileURLToPath(new URL('../fixtures/preview', import.meta.url));
const failDir = fileURLToPath(new URL('../fixtures/preview-fail', import.meta.url));

test('Tessa runs browser and load checks and Flo moves a passing story to review', async () => {
  const preview = await startPreview(previewDir);
  try {
    const outcome = await flowQaStory({
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 21,
      head_sha: sha,
      story: 21,
      storyMarkdown: passStory,
      target_url: preview.url,
      target_kind: 'preview',
      allowed_hosts: ['127.0.0.1'],
      allow_private_network: true,
      artifact_dir: mkdtempSync(join(tmpdir(), 'tessa-pass-')),
      check_timeout_seconds: 8,
      run_timeout_seconds: 40,
    });
    assert.equal(outcome.tessa.result.schema, 'qa-result');
    assert.equal(outcome.tessa.result.overall, 'pass', JSON.stringify(outcome.tessa.result, null, 2));
    assert.equal(outcome.decision.action, 'move-to-review');
    assert.equal(outcome.tessa.result.criteria.find((c) => c.id === 'AC1')?.evidence.some((e) => e.kind === 'browser' || e.kind === 'screenshot'), true);
    assert.equal(outcome.tessa.result.criteria.find((c) => c.id === 'AC3')?.evidence.some((e) => e.kind === 'smoke' || e.kind === 'load'), true);
    assert.deepEqual(outcome.tessa.load.runs.map((r) => r.mode), ['smoke', 'load', 'performance']);
  } finally {
    await preview.close();
  }
});

test('Flo sends a failing UI story back to Cody with the failing criterion listed', async () => {
  const preview = await startPreview(failDir);
  try {
    const outcome = await flowQaStory({
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 21,
      head_sha: sha,
      story: 21,
      storyMarkdown: failStory,
      load_defaults: shortLoad,
      target_url: preview.url,
      target_kind: 'preview',
      allowed_hosts: ['127.0.0.1'],
      allow_private_network: true,
      artifact_dir: mkdtempSync(join(tmpdir(), 'tessa-fail-')),
      check_timeout_seconds: 8,
      run_timeout_seconds: 40,
    });
    assert.equal(outcome.tessa.result.overall, 'fail');
    assert.equal(outcome.decision.action, 'send-back-to-cody');
    if (outcome.decision.action === 'send-back-to-cody') {
      assert.deepEqual(outcome.decision.failing_criteria?.map((c) => c.id), ['AC1']);
      assert.equal(outcome.decision.failed_attempts, undefined, 'this local loop does not count; Flo\'s tool does');
    }
  } finally {
    await preview.close();
  }
});

test('demo installs Tessa on a factory double and gates a story', async () => {
  const out = mkdtempSync(join(tmpdir(), 'tessa-demo-'));
  const { report } = await runDemo(out, { load_defaults: shortLoad });
  assert.equal(report.pass.decision.action, 'move-to-review');
  assert.equal(report.fail.decision.action, 'send-back-to-cody');
  assert.equal(report.installed.models.tier, null);
  assert.equal(report.open_decisions.model_tier, null);
  assert.ok(report.pass.evidence_kinds.includes('browser') || report.pass.evidence_kinds.includes('screenshot'));
  assert.ok(report.pass.evidence_kinds.includes('smoke') || report.pass.evidence_kinds.includes('load'));
});
