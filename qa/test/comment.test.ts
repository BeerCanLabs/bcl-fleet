import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commentMarker, renderComment } from '../src/comment.ts';
import { postEvidenceComment, type CommentPoster } from '../src/github.ts';
import type { QaBrowserResult } from '../src/types.ts';

const sha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const result: QaBrowserResult = {
  kind: 'qa-result',
  check: 'browser',
  repo: 'BeerCanLabs/bcl-fleet',
  pr: 51,
  head_sha: sha,
  story: '#21',
  target_url: 'http://127.0.0.1:4173',
  target_kind: 'preview',
  verdict: 'fail',
  criteria: [
    {
      id: 'AC1',
      text: 'home',
      result: 'pass',
      evidence: { screenshot: 'AC1.png', console_errors: [], network_errors: [], log: 'ok' },
    },
    {
      id: 'AC2',
      text: 'register',
      result: 'fail',
      evidence: {
        screenshot: 'AC2.png',
        console_errors: ['registration panel failed to render'],
        network_errors: ['GET /missing-asset.json HTTP 404'],
        log: 'expect_text "Register a product" timed out',
        reason: 'missing text',
      },
    },
  ],
  checks: ['browser'],
  artifacts: ['AC1.png', 'AC2.png'],
  agent: { role: 'qa', agentName: 'Tessa' },
  started_at: '2026-12-20T00:00:00.000Z',
  finished_at: '2026-12-20T00:00:01.000Z',
};

test('comment lists pass or fail per criterion with screenshots and error logs', () => {
  const body = renderComment(result);
  assert.match(body, /## Tessa browser checks/);
  assert.match(body, /\| AC1 \| pass \|/);
  assert.match(body, /\| AC2 \| fail \|/);
  assert.match(body, /screenshot `AC2.png`/);
  assert.match(body, /registration panel failed to render/);
  assert.match(body, /GET \/missing-asset.json HTTP 404/);
  assert.ok(body.includes(commentMarker(sha)));
});

test('re-running the same head updates the marked comment', async () => {
  const comments = [{ id: 7, body: `${commentMarker(sha)}\nold` }];
  const poster: CommentPoster = {
    async list() { return comments; },
    async create() { throw new Error('should update, not create'); },
    async update(_repo, id, body) {
      assert.equal(id, 7);
      comments[0] = { id, body };
      return { url: 'https://example.test/comment/7' };
    },
  };
  const posted = await postEvidenceComment(poster, 'BeerCanLabs/bcl-fleet', 51, sha, renderComment(result));
  assert.equal(posted.updated, true);
  assert.match(comments[0]!.body, /Tessa browser checks/);
});

test('comment rendering refuses a secret-shaped value', () => {
  const leaky = structuredClone(result);
  leaky.criteria[1]!.evidence.log = 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB';
  assert.throws(() => renderComment(leaky), /secret_rejected/);
});
