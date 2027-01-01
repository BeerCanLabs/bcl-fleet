import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assembleQaResult } from '../src/assemble.ts';
import { classifyCriterion } from '../src/classify.ts';
import type { QaBrowserResult } from '../src/types.ts';

const sha = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

function browser(partial: Partial<QaBrowserResult> & Pick<QaBrowserResult, 'criteria' | 'verdict'>): QaBrowserResult {
  return {
    kind: 'qa-result',
    check: 'browser',
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 21,
    head_sha: sha,
    story: '#21',
    target_url: 'http://127.0.0.1:4173',
    target_kind: 'preview',
    checks: ['browser'],
    artifacts: [],
    agent: { role: 'qa', agentName: 'Tessa' },
    started_at: '2026-12-20T00:00:00.000Z',
    finished_at: '2026-12-20T00:00:01.000Z',
    ...partial,
  };
}

test('classifies UI, load and other criteria', () => {
  assert.equal(classifyCriterion({ id: 'AC1', given: '', when: 'opens /', then: 'shows "Home"', verify: 'e2e' }), 'browser');
  assert.equal(classifyCriterion({ id: 'AC2', given: '', when: 'smoke checks run', then: 'p95 stays in threshold', verify: 'load' }), 'load');
  assert.equal(classifyCriterion({ id: 'AC3', given: '', when: 'unit tests run', then: 'they return 0', verify: 'unit' }), 'other');
});

test('assembles a contract qa-result with browser and load evidence', () => {
  const result = assembleQaResult({
    story: 21,
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 21,
    head_sha: sha,
    criteria: [
      { id: 'AC1', given: 'preview open', when: 'visitor opens /', then: 'page shows Home', verify: 'e2e' },
      { id: 'AC2', given: 'preview reachable', when: 'smoke checks run', then: 'p95 stays in threshold', verify: 'load' },
    ],
    browser: browser({
      verdict: 'pass',
      criteria: [{
        id: 'AC1',
        text: 'home',
        result: 'pass',
        evidence: { screenshot: '/tmp/AC1.png', console_errors: [], network_errors: [], log: 'ok' },
      }],
    }),
    load: {
      target_url: 'http://127.0.0.1:4173/health',
      verdict: 'pass',
      runs: [{
        mode: 'smoke',
        request_count: 5,
        error_rate: 0,
        latency_ms: { p50: 1, p95: 2, p99: 3 },
        thresholds: { p95_ms: 500, error_rate: 0.01 },
        verdict: 'pass',
      }],
    },
  });
  assert.equal(result.schema, 'qa-result');
  assert.equal(result.overall, 'pass');
  assert.equal(result.criteria[0]?.evidence.some((e) => e.kind === 'browser' || e.kind === 'screenshot'), true);
  assert.equal(result.criteria[1]?.evidence.some((e) => e.kind === 'smoke' || e.kind === 'load'), true);
});

test('a failing browser criterion makes overall fail', () => {
  const result = assembleQaResult({
    story: 21,
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 21,
    head_sha: sha,
    criteria: [
      { id: 'AC1', given: 'preview open', when: 'visitor opens /', then: 'page shows Home', verify: 'e2e' },
    ],
    browser: browser({
      verdict: 'fail',
      criteria: [{
        id: 'AC1',
        text: 'home',
        result: 'fail',
        evidence: { console_errors: ['boom'], network_errors: [], log: 'missing text', reason: 'missing text' },
      }],
    }),
    load: { target_url: 'http://127.0.0.1:4173/health', verdict: 'pass', runs: [] },
  });
  assert.equal(result.overall, 'fail');
  assert.equal(result.criteria[0]?.result, 'fail');
});

test('a page that was only opened says so, when it passed', () => {
  const asked = (when: string, result: 'pass' | 'fail', steps?: []) => assembleQaResult({
    story: 21, repo: 'BeerCanLabs/bcl-fleet', pr: 21, head_sha: sha,
    criteria: [{ id: 'AC1', given: 'x', when, then: 'the page shows "Paid"', verify: 'e2e', ...(steps ? { browser: [{ action: 'click', selector: 'button' }] } : {}) }],
    browser: browser({ verdict: result, criteria: [{ id: 'AC1', text: 'x', result, evidence: { console_errors: [], network_errors: [], log: 'ok' } }] }),
    load: { target_url: 'http://127.0.0.1:4173/health', verdict: 'pass', runs: [] },
  }).criteria[0]!.evidence.filter((e) => e.kind === 'other' && /^the page was only opened/.test(e.summary)).length;
  assert.deepEqual([asked('a guest opens /cart and pays', 'pass'), asked('a guest opens /pay', 'pass'), asked('a guest opens /cart and pays', 'fail'), asked('a guest opens /cart and pays', 'pass', [])], [1, 0, 0, 0]);
});
