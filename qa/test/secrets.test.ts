// The secret-shape check Tessa runs over her output (process/secrets-rule.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets } from '../src/secrets.ts';

// Built at run time, so no token-shaped text is committed.
const part = (head: string) => head + 'a'.repeat(12);
const jwt = [part('eyJ'), part('b'), part('c')].join('.');

test('a JSON web token is still found, and near misses are not', () => {
  for (const text of [jwt, `token=${jwt}`, `x-${jwt}.`, `https://h/?t=${jwt}&a=1`]) {
    assert.deepEqual(findSecrets(text).map((h) => h.kind), ['jwt'], text.slice(0, 20));
  }
  for (const text of [jwt.replace('.', ' '), ['eyJshort', part('b'), part('c')].join('.'), `x_${jwt}`, part('eyJ')]) {
    assert.deepEqual(findSecrets(text), []);
  }
});

test('long text that almost matches is read in time that grows with its length', () => {
  for (const text of ['eyJ' + 'a'.repeat(9) + '-eyJ'.repeat(100_000), 'a.'.repeat(200_000), 'eyJaaaaaaaaaaaaa.'.repeat(30_000)]) {
    const start = process.cpuUsage();
    findSecrets(text);
    const used = process.cpuUsage(start);
    assert.ok((used.user + used.system) / 1000 < 2_000, `${text.length} characters took ${(used.user + used.system) / 1000} ms of CPU`);
  }
});
