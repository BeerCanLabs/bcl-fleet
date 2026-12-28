// Partial secret-echo redaction contract (docs/thanos-environments.md, "GCP service-account keys in Keymaster, and
// partial secret echoes", item 3). Keys and tokens here are generated for the test or fake.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { rememberSecretValue, scrub } from '../src/secrets.ts';
import { cpuTime } from './cpu-time.ts';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TOKEN = 'fake-gcp-access-token-held-in-keymaster-9Z';
const KEY_ID = 'fakeprivatekeyid0123456789abcdef';
const AWS_SECRET = 'fake/aws+secret held in "keymaster" 7Q';
const SA = JSON.stringify({ type: 'service_account', project_id: 'my-project-1', private_key_id: KEY_ID, private_key: PEM, client_email: 'thanos@my-project-1.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token' });

rememberSecretValue(SA);
rememberSecretValue(TOKEN);
rememberSecretValue(JSON.stringify({ aws_access_key_id: 'fakekeyid-for-thanos', aws_secret_access_key: AWS_SECRET }));

const body = PEM.trim().split('\n').filter((l) => !l.startsWith('-----'));
const red = (s: string) => scrub(s);

test('whole delivered values and their encoded forms are still redacted', () => {
  assert.equal(red('bad ' + TOKEN), 'bad [redacted]');
  assert.equal(red('bad ' + encodeURIComponent(AWS_SECRET)), 'bad [redacted]');
  assert.equal(red('bad ' + JSON.stringify(AWS_SECRET).slice(1, -1)), 'bad [redacted]');
});

test('prefixes, suffixes and middle pieces of a delivered token are redacted', () => {
  assert.equal(red('token ' + TOKEN.slice(0, 20) + ' refused'), 'token [redacted] refused');
  assert.equal(red('token ' + TOKEN.slice(-15) + ' refused'), 'token [redacted] refused');
  assert.equal(red('token ' + TOKEN.slice(10, 24) + ' refused'), 'token [redacted] refused');
  assert.equal(red('token ' + TOKEN.slice(0, 12) + ' refused'), 'token [redacted] refused');
});

test('private key body lines, pieces of them, and JSON-escaped forms are redacted', () => {
  for (const l of body) assert.equal(red('key: ' + l), 'key: [redacted]', 'a body line');
  assert.equal(red('key: ' + body[3]!.slice(5, 25)), 'key: [redacted]');
  const across = body[2]!.slice(-8) + body[3]!.slice(0, 8);
  assert.equal(red('key: ' + across), 'key: [redacted]', 'a piece across a line break');
  const escaped = JSON.stringify(PEM).slice(1, -1);
  assert.equal(red('key: ' + escaped), 'key: [redacted]');
  const escPiece = escaped.slice(escaped.indexOf('\\n') + 2, escaped.indexOf('\\n') + 40);
  assert.ok(!red('key: ' + escPiece).includes(escPiece.slice(0, 12)), 'escaped piece');
  const dbl = escaped.replace(/\\n/g, '\\\\n');
  const out = red('key: ' + dbl);
  for (const l of body) assert.ok(!out.includes(l.slice(0, 20)), 'double-escaped body');
  assert.equal(red('id ' + KEY_ID), 'id [redacted]');
  assert.equal(red('id ' + KEY_ID.slice(4, 22)), 'id [redacted]');
});

test('pieces of an AWS secret with spaces, whole words, are redacted', () => {
  assert.equal(red('bad ' + AWS_SECRET), 'bad [redacted]');
  // A whole-word piece is redacted when it has a digit (item 3); 'secret held in' has none and is left alone by design.
  const piece = 'held in "keymaster" 7Q';
  assert.ok(AWS_SECRET.includes(piece));
  assert.equal(red('said ' + piece + ' there'), 'said [redacted] there');
  assert.equal(red('said secret held in here'), 'said secret held in here');
});

test('URL-encoded pieces are redacted', () => {
  const enc = encodeURIComponent(AWS_SECRET);
  assert.equal(red('bad ' + enc.slice(4, 22)), 'bad [redacted]');
});

test('normal non-secret output is preserved', () => {
  const prose = [
    'Deploy failed: the Cloud Run service could not be updated because the revision is not ready.',
    'service_account keys are not written to a file; client_email is thanos@my-project-1.iam.gserviceaccount.com',
    'Terraform plan: 5 to add, 0 to change, 0 to destroy.',
    'ERROR: (gcloud.projects.describe) Request had invalid authentication credentials. Expected OAuth 2 access token.',
    'project my-project-1 region us-central1 sha 7c3e1b9a4d2f6081c5e7a3b9d1f4e6a8c2b0d9f7',
    'private_key_id and token_uri are fields of the key; type service_account',
    'credential reference keymaster:thanos/gcp was delivered by the factory harness in GCP',
    'GCP accepts the Keymaster credential keymaster:thanos/gcp delivered by the factory harness (a service-account key) for project my-project-1',
  ];
  for (const p of prose) assert.equal(red(p), p, p);
});

test('short pieces below the documented limits are left alone, by design', () => {
  const short = TOKEN.slice(0, 6);
  assert.equal(red('x ' + short + ' y'), 'x ' + short + ' y');
});

test('scrubbing stays fast on long output: repeated a1. takes little CPU time, and it grows with the length (review of PR #176)', () => {
  const text = (length: number) => 'a1.'.repeat(Math.ceil(length / 3)).slice(0, length);
  const [short, usual, long] = [text(25_000), text(100_000), text(200_000)];
  // About 10 ms; before the review fix it was about 3400 ms. First, so slow code fails here and not minutes later.
  const first = cpuTime(() => scrub(short), 1);
  assert.ok(first < 500, 'scrub of 25 KB took ' + first.toFixed(1) + ' ms of CPU time');
  const ms = cpuTime(() => scrub(usual));
  assert.ok(ms < 500, 'scrub of 100 KB took ' + ms.toFixed(1) + ' ms of CPU time');
  // 8 times the text takes about 8 times as long; it would be 64 times if the time grew with the square.
  const growth = cpuTime(() => scrub(long)) / cpuTime(() => scrub(short));
  assert.ok(growth < 20, '8 times the text took ' + growth.toFixed(1) + ' times as long');
  assert.equal(scrub(usual), usual);
});
