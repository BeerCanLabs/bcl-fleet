// Review of the Keymaster credentials change: a delivered value that a cloud echoes URL-encoded or JSON-escaped is
// still the secret, so it is replaced with [redacted] (docs/thanos-environments.md, "Credentials held in Keymaster", item 6).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rememberSecretValue, scrub } from '../src/secrets.ts';

// Fake value, not a real credential.
const VALUE = 'fake/secret+held in "keymaster" 7Q';

test('a delivered secret echoed URL-encoded or JSON-escaped by a cloud is redacted', () => {
  rememberSecretValue(VALUE);
  const pct = encodeURIComponent(VALUE);
  const forms = [
    VALUE,
    pct,
    pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    pct.replace(/%20/g, '+'),
    [...VALUE].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))).join(''),
    JSON.stringify(VALUE).slice(1, -1),
  ];
  for (const f of forms) {
    const out = scrub('cloud refused: credential ' + f + ' is invalid');
    assert.equal(out, 'cloud refused: credential [redacted] is invalid', 'an encoded form was not redacted');
  }
});
