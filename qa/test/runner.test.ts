import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPreview } from '../src/preview.ts';
import { runBrowserChecks } from '../src/runner.ts';

const sha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const passStory = readFileSync(new URL('../fixtures/story-pass.md', import.meta.url), 'utf8');
const failStory = readFileSync(new URL('../fixtures/story-fail.md', import.meta.url), 'utf8');
const hangStory = readFileSync(new URL('../fixtures/story-hang.md', import.meta.url), 'utf8');
const previewDir = fileURLToPath(new URL('../fixtures/preview', import.meta.url));
const failDir = fileURLToPath(new URL('../fixtures/preview-fail', import.meta.url));

function outDir(): string {
  return mkdtempSync(join(tmpdir(), 'qa-browser-'));
}

test('browser checks pass UI criteria against the fixture preview and skip unit criteria', async () => {
  const preview = await startPreview(previewDir);
  try {
    const artifact_dir = outDir();
    const result = await runBrowserChecks({
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 51,
      head_sha: sha,
      storyMarkdown: passStory,
      target_url: preview.url,
      target_kind: 'preview',
      allowed_hosts: ['127.0.0.1'],
      allow_private_network: true,
      artifact_dir,
      check_timeout_seconds: 10,
      run_timeout_seconds: 60,
    });
    assert.equal(result.verdict, 'pass', JSON.stringify(result.criteria, null, 2));
    assert.equal(result.criteria.find((c) => c.id === 'AC1')?.result, 'pass');
    assert.equal(result.criteria.find((c) => c.id === 'AC2')?.result, 'pass');
    assert.equal(result.criteria.find((c) => c.id === 'AC3')?.result, 'skipped');
    assert.ok(existsSync(join(artifact_dir, 'AC1.png')));
    assert.ok(existsSync(join(artifact_dir, 'qa-result.json')));
  } finally {
    await preview.close();
  }
});

test('a failing UI criterion records a screenshot, console errors and network errors', async () => {
  const preview = await startPreview(failDir);
  try {
    const artifact_dir = outDir();
    const result = await runBrowserChecks({
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 51,
      head_sha: sha,
      storyMarkdown: failStory,
      target_url: preview.url,
      target_kind: 'preview',
      allowed_hosts: ['127.0.0.1'],
      allow_private_network: true,
      artifact_dir,
      check_timeout_seconds: 8,
      run_timeout_seconds: 30,
    });
    assert.equal(result.verdict, 'fail');
    const ac1 = result.criteria[0]!;
    assert.equal(ac1.result, 'fail');
    assert.ok(ac1.evidence.screenshot && existsSync(ac1.evidence.screenshot));
    assert.ok(ac1.evidence.console_errors.some((e) => /registration panel failed/.test(e)));
    assert.ok(ac1.evidence.network_errors.some((e) => /missing-asset/.test(e)));
  } finally {
    await preview.close();
  }
});

test('a host that is not allow-listed is blocked and no criterion passes', async () => {
  const result = await runBrowserChecks({
    repo: 'BeerCanLabs/bcl-fleet',
    pr: 51,
    head_sha: sha,
    storyMarkdown: passStory,
    target_url: 'https://example.com/',
    target_kind: 'preview',
    allowed_hosts: ['127.0.0.1'],
    artifact_dir: outDir(),
    check_timeout_seconds: 5,
    run_timeout_seconds: 10,
  });
  assert.equal(result.verdict, 'blocked');
  assert.match(result.blocked_reason ?? '', /allow-list/);
  assert.ok(result.criteria.every((c) => c.result !== 'pass'));
});

test('a hanging preview fails the criterion when the check timeout is reached', async () => {
  const preview = await startPreview(previewDir);
  try {
    const result = await runBrowserChecks({
      repo: 'BeerCanLabs/bcl-fleet',
      pr: 51,
      head_sha: sha,
      storyMarkdown: hangStory,
      target_url: preview.url,
      target_kind: 'preview',
      allowed_hosts: ['127.0.0.1'],
      allow_private_network: true,
      artifact_dir: outDir(),
      check_timeout_seconds: 2,
      run_timeout_seconds: 20,
    });
    assert.equal(result.criteria.find((c) => c.id === 'AC1')?.result, 'fail');
    assert.match(result.criteria.find((c) => c.id === 'AC1')?.evidence.log ?? '', /timeout/i);
  } finally {
    await preview.close();
  }
});
