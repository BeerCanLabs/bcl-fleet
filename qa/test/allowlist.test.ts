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

test('refuses a production-looking host whatever its label, unless production is stated to be false', () => {
  for (const kind of ['preview', 'non-prod'] as const) {
    for (const host of ['prod.example.test', 'app-prod.example.test', 'api.production.example.test', 'prod.example.test.']) {
      const r = checkTarget(`https://${host}/`, kind, [host]);
      assert.equal(r.ok, false, `${host} ${kind}`);
      assert.match(r.reason ?? '', /looks like production/);
    }
  }
  assert.equal(checkTarget('https://prod.example.test/', 'preview', ['prod.example.test'], { production: false }).ok, true);
  assert.equal(checkTarget('https://app.non-prod.example.test/', 'non-prod', ['app.non-prod.example.test']).ok, true);
});

test('refuses a target declared production whatever its name', () => {
  const r = checkTarget('https://shop.example.test/', 'non-prod', ['shop.example.test'], { production: true });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /declared production/);
});

test('wildcard hosts match a subdomain', () => {
  assert.equal(hostAllowed('pr-12.preview.example.test', ['*.preview.example.test']), true);
  assert.equal(hostAllowed('example.test', ['*.preview.example.test']), false);
});
