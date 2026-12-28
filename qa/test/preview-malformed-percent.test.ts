// A path with malformed percent-encoding on Tessa's preview server gets a normal answer, not a crash
// (docs/guided-setup.md, "A path with malformed percent-encoding on Tessa's preview server gets a normal answer, not a crash").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPreview } from '../src/preview.ts';

const previewDir = fileURLToPath(new URL('../fixtures/preview', import.meta.url));
const previewSrc = fileURLToPath(new URL('../src/preview.ts', import.meta.url));
const BAD = ['/%ZZ', '/%', '/%E0%A4%A', '/index%ZZ.html', '/a/b/%', '/%C3%28'];

function raw(port: number, path: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const q = httpRequest({ host: '127.0.0.1', port, path }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: t }));
    });
    q.on('error', reject);
    q.end();
  });
}

test('a path that is not valid percent-encoding gets 404 not found, and the preview server keeps running', async () => {
  const preview = await startPreview(previewDir);
  try {
    for (const path of BAD) {
      const got = await raw(preview.port, path);
      assert.equal(got.status, 404, path);
      assert.equal(got.text, 'not found', path);
      const after = await raw(preview.port, '/');
      assert.equal(after.status, 200, 'the preview server still answers after ' + path);
    }
  } finally { await preview.close(); }
});

test('a path that is not valid percent-encoding is looked up as written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-preview-literal-'));
  writeFileSync(join(dir, 'index.html'), '<p>home</p>');
  writeFileSync(join(dir, 'a%ZZb.txt'), 'literal percent');
  const preview = await startPreview(dir);
  try {
    const got = await raw(preview.port, '/a%ZZb.txt');
    assert.equal(got.status, 200);
    assert.equal(got.text, 'literal percent');
  } finally { await preview.close(); }
});

test('valid percent-encoding is still decoded, and other requests keep their answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qa-preview-valid-'));
  writeFileSync(join(dir, 'index.html'), '<p>home</p>');
  writeFileSync(join(dir, 'my page.html'), '<p>space</p>');
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'index.html'), '<p>sub</p>');
  const preview = await startPreview(dir);
  try {
    assert.equal((await raw(preview.port, '/my%20page.html')).text, '<p>space</p>');
    assert.equal((await raw(preview.port, '/sub/')).text, '<p>sub</p>');
    assert.equal((await raw(preview.port, '/sub')).text, '<p>sub</p>');
    assert.equal((await raw(preview.port, '/health')).status, 200);
    assert.equal((await raw(preview.port, '/console-error')).status, 200);
    const missing = await raw(preview.port, '/nope.html');
    assert.equal(missing.status, 404);
    assert.equal(missing.text, 'not found');
    const fixture = await startPreview(previewDir);
    try {
      assert.equal((await raw(fixture.port, '/index%2Ehtml')).status, 200);
      assert.equal((await raw(fixture.port, '/..%2f..%2fetc/passwd')).status, 403);
      assert.equal((await raw(fixture.port, '/%2e%2e%2f%2e%2e%2fetc/passwd')).status, 403);
    } finally { await fixture.close(); }
  } finally { await preview.close(); }
});

test('the preview server command keeps running after a request whose path is not valid percent-encoding', async () => {
  const child = spawn(process.execPath, [previewSrc, previewDir, '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise<string>((resolve) => child.stdout.once('data', (d) => resolve(String(d).trim())));
    const port = Number(new URL(url).port);
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    const bad = await raw(port, '/%ZZ');
    assert.equal(bad.status, 404);
    await Promise.race([exited, new Promise((r) => setTimeout(r, 300))]);
    assert.equal(child.exitCode, null, 'the preview server process is still running');
    assert.equal((await raw(port, '/')).status, 200);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('a path cannot leave the preview folder, not even for a folder whose name starts the same', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'qa-preview-out-'));
  for (const d of ['site', 'site-private']) mkdirSync(join(parent, d));
  writeFileSync(join(parent, 'site', 'index.html'), 'home');
  writeFileSync(join(parent, 'site-private', 'a.txt'), 'private');
  const preview = await startPreview(join(parent, 'site'));
  try {
    assert.equal((await raw(preview.port, '/')).status, 200);
    assert.equal((await raw(preview.port, '/..%2fsite-private/a.txt')).status, 403);
  } finally { await preview.close(); }
});
