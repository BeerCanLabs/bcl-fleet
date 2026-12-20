import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTarget, hostAllowed } from '../src/allowlist.ts';

test('allows a preview host on the allow-list', () => {
  const r = checkTarget('http://127.0.0.1:4173/', 'preview', ['127.0.0.1']);
  assert.equal(r.ok, true);
});

test('refuses a host that is not on the allow-list', () => {
  const r = checkTarget('https://preview.example.test/', 'preview', ['127.0.0.1']);
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /allow-list/);
});

test('refuses a production-looking host unless marked non-prod', () => {
  const blocked = checkTarget('https://prod.example.test/', 'preview', ['prod.example.test']);
  assert.equal(blocked.ok, false);
  const allowed = checkTarget('https://prod.example.test/', 'non-prod', ['prod.example.test']);
  assert.equal(allowed.ok, true);
});

test('wildcard hosts match a subdomain', () => {
  assert.equal(hostAllowed('pr-12.preview.example.test', ['*.preview.example.test']), true);
  assert.equal(hostAllowed('example.test', ['*.preview.example.test']), false);
});
