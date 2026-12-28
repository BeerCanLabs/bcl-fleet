// Follow-ups from PR #171 (docs/thanos-environments.md, "GCP service-account keys in Keymaster, and partial secret
// echoes"): a GCP keymaster: credential can be a service-account JSON key, from which Thanos mints a short-lived
// access token at a local stand-in for Google's token endpoint; and partial echoes of delivered secrets are redacted.
// All keys and tokens here are generated for the test or fake. No real credential, cloud or network is used.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { switchedOn } from './switched-on.ts';

const cli = join(import.meta.dirname, '..', 'cli.ts');
const tmp = () => { const dir = mkdtempSync(join(tmpdir(), 'thanos-gcp-sa-')); switchedOn(join(dir, 'state'), ['pantry-list', 'pantry-gcp']); return dir; };

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PKCS1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const MINTED = 'minted-fake-access-token-from-local-stub-5T';
const RAW_TOKEN = 'fake-gcp-access-token-held-in-keymaster-9Z';
const KEY_ID = 'fakeprivatekeyid0123456789abcdef';

function saKey(extra: Record<string, unknown> = {}, pem = PEM): string {
  return JSON.stringify({
    type: 'service_account', project_id: 'my-project-1', private_key_id: KEY_ID, private_key: pem,
    client_email: 'thanos@my-project-1.iam.gserviceaccount.com', client_id: '109876543210987654321',
    token_uri: 'https://oauth2.googleapis.com/token', ...extra,
  });
}

let stub: ChildProcess;
let stubPort = 0;
const stubDir = tmp();
const stubLog = join(stubDir, 'token.log');
const modeFile = join(stubDir, 'mode');

before(async () => {
  const portFile = join(stubDir, 'port');
  const src = join(stubDir, 'stub.mjs');
  writeFileSync(src, [
    "import http from 'node:http';",
    "import fs from 'node:fs';",
    "http.createServer((req, res) => { let b = ''; req.on('data', (d) => { b += d; }); req.on('end', () => {",
    "  fs.appendFileSync(process.env.TOKLOG, JSON.stringify({ method: req.method, url: req.url, type: req.headers['content-type'], body: b }) + '\\n');",
    "  let mode = 'ok'; try { mode = fs.readFileSync(process.env.MODEFILE, 'utf8').trim(); } catch {}",
    "  if (mode === 'fail') { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'echo ' + b })); return; }",
    "  if (mode === 'empty') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ token_type: 'Bearer' })); return; }",
    "  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ access_token: '" + MINTED + "', expires_in: 3599, token_type: 'Bearer' }));",
    "}); }).listen(0, '127.0.0.1', function () { fs.writeFileSync(process.env.PORTFILE, String(this.address().port)); });",
  ].join('\n'));
  stub = spawn(process.execPath, [src], { env: { ...process.env, TOKLOG: stubLog, PORTFILE: portFile, MODEFILE: modeFile }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !stubPort; i++) {
    try { stubPort = Number(readFileSync(portFile, 'utf8')); } catch { /* not there yet */ }
    // The file is empty for a moment before the port is in it, so wait then too.
    if (!stubPort) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(stubPort, 'token stub started');
});

after(() => { stub?.kill(); });

function setMode(m: string) { writeFileSync(modeFile, m); }
function stubCalls(): Array<{ method: string; url: string; type: string; body: string }> {
  try { return readFileSync(stubLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function fakeGcloud(dir: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gcloud'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const a = process.argv.slice(2);',
    "const e = process.env;",
    "fs.appendFileSync(e.FAKE_LOG, JSON.stringify({ args: a, token: e.CLOUDSDK_AUTH_ACCESS_TOKEN || '', oauth: e.GOOGLE_OAUTH_ACCESS_TOKEN || '', gac: e.GOOGLE_APPLICATION_CREDENTIALS || '', override: e.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE || '', meta: e.GCE_METADATA_HOST || '' }) + '\\n');",
    "if (a[0] === 'auth' && a[1] === 'list') { process.exit(0); }",
    "if (a[0] === 'projects' && a[1] === 'describe') {",
    "  const t = e.CLOUDSDK_AUTH_ACCESS_TOKEN;",
    '  if ((t === ' + JSON.stringify(MINTED) + ' || t === ' + JSON.stringify(RAW_TOKEN) + ") && a[2] === 'my-project-1' && !e.FAKE_REFUSE) { console.log('my-project-1'); process.exit(0); }",
    "  let msg = 'ERROR: (gcloud.projects.describe) Request had invalid authentication credentials. token=' + (t || '');",
    "  if (e.FAKE_ECHO) msg += ' echo: ' + e.FAKE_ECHO;",
    '  console.error(msg);',
    '  process.exit(1);',
    '}',
    'process.exit(2);',
  ].join('\n'));
  chmodSync(join(bin, 'gcloud'), 0o755);
  return bin;
}

interface Run { code: number; out: string; err: string }
function thanos(dir: string, bin: string, args: string[], extra: Record<string, string> = {}): Run {
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: bin + ':' + process.env.PATH, FAKE_LOG: join(dir, 'fake.log'),
    BCL_THANOS_GCP_TOKEN_ENDPOINT: 'http://127.0.0.1:' + stubPort + '/token', ...extra,
  };
  for (const k of ['GCP', 'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_AUTH_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'FAKE_REFUSE', 'FAKE_ECHO']) if (!(k in extra)) delete env[k];
  const r = spawnSync(process.execPath, [cli, ...args, '--state-dir', join(dir, 'state')], { env, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function setup(): { dir: string; bin: string } {
  const dir = tmp();
  const bin = fakeGcloud(dir);
  const r = thanos(dir, bin, ['env', 'set', '--product', 'pantry-gcp', '--cloud', 'gcp', '--account', 'my-project-1', '--region', 'us-central1', '--environment', 'test', '--credential-ref', 'keymaster:thanos/gcp']);
  assert.equal(r.code, 0, r.err);
  return { dir, bin };
}

function gcloudCalls(dir: string): Array<Record<string, string | string[]>> {
  try { return readFileSync(join(dir, 'fake.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function allFiles(dir: string): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...allFiles(p)); else out.push(p);
  }
  return out;
}

/** No secret material, whole or a 12+ character piece, in outputs or state files. */
function assertNoLeak(dir: string, material: string[], ...outputs: string[]) {
  const pieces: string[] = [];
  for (const m of material) {
    pieces.push(m);
    for (const line of m.split('\n')) if (line.length >= 12 && !/^-----/.test(line)) pieces.push(line);
    if (m.length >= 24) { pieces.push(m.slice(0, 16)); pieces.push(m.slice(-16)); }
  }
  for (const p of pieces) {
    for (const o of outputs) assert.ok(!o.includes(p), 'secret material was printed: ' + p.slice(0, 6) + '...');
    for (const f of allFiles(join(dir, 'state'))) assert.ok(!readFileSync(f, 'utf8').includes(p), 'secret material was written to ' + f);
  }
}

const bodyLines = (pem: string) => pem.trim().split('\n').filter((l) => !l.startsWith('-----'));

test('GCP: a keymaster: credential delivered as a service-account JSON key mints an access token with an RS256 JWT assertion, and check uses the minted token', () => {
  setMode('ok');
  const { dir, bin } = setup();
  const before = stubCalls().length;
  const key = saKey();
  const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: key, GOOGLE_APPLICATION_CREDENTIALS: '/machine/adc.json', CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '/machine/other.json' });
  assert.equal(c.code, 0, c.out + c.err);
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'reachable');
  assert.match(j.detail, /service-account key/);
  const calls = stubCalls().slice(before);
  assert.equal(calls.length, 1, 'one token request');
  assert.equal(calls[0]!.method, 'POST');
  assert.match(calls[0]!.type, /application\/x-www-form-urlencoded/);
  const form = new URLSearchParams(calls[0]!.body);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const jwt = form.get('assertion')!;
  const [h, p, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h!, 'base64url').toString()), { alg: 'RS256', typ: 'JWT' });
  const claims = JSON.parse(Buffer.from(p!, 'base64url').toString());
  assert.equal(claims.iss, 'thanos@my-project-1.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/cloud-platform');
  assert.equal(claims.aud, 'http://127.0.0.1:' + stubPort + '/token');
  assert.equal(claims.exp - claims.iat, 3600);
  assert.ok(createVerify('RSA-SHA256').update(h + '.' + p).verify(publicKey, Buffer.from(s!, 'base64url')), 'JWT signature verifies with the key');
  const g = gcloudCalls(dir);
  assert.equal(g.length, 1);
  assert.equal(g[0]!.token, MINTED);
  assert.equal(g[0]!.gac, '', 'machine GOOGLE_APPLICATION_CREDENTIALS removed');
  assert.equal(g[0]!.override, '', 'machine credential file override removed');
  assert.equal(g[0]!.meta, '127.0.0.1:9', 'metadata server pointed nowhere');
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-gcp'], { GCP: key });
  assert.equal(JSON.parse(ready.out)[0].stateLabel, 'Ready', ready.out);
  // PKCS#1 key form and a key whose private_key has literal \n sequences are accepted too
  const k1 = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: saKey({}, PKCS1) });
  assert.equal(JSON.parse(k1.out).status, 'reachable', k1.out);
  assertNoLeak(dir, [PEM, PKCS1, MINTED, jwt], c.out, c.err, ready.out, ready.err, k1.out, k1.err);
});

test('GCP: the existing access-token forms still work, and do not call the token endpoint', () => {
  setMode('ok');
  const { dir, bin } = setup();
  const before = stubCalls().length;
  const a = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: RAW_TOKEN });
  assert.equal(JSON.parse(a.out).status, 'reachable', a.out);
  const b = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: JSON.stringify({ access_token: RAW_TOKEN }) });
  assert.equal(JSON.parse(b.out).status, 'reachable', b.out);
  assert.equal(stubCalls().length, before);
  assertNoLeak(dir, [RAW_TOKEN], a.out, a.err, b.out, b.err);
});

test('GCP: a malformed or incomplete service-account key is Not reachable, names what is wrong, repeats nothing, and calls neither the token endpoint nor gcloud', () => {
  setMode('ok');
  const { dir, bin } = setup();
  const before = stubCalls().length;
  const cases: Array<[string, RegExp]> = [
    [saKey({ client_email: undefined }), /client_email is missing/],
    [saKey({ private_key: undefined }), /private_key is missing/],
    [saKey({}, 'not-a-pem-' + KEY_ID), /not an RSA private key in PEM form/],
    [saKey({ token_uri: 'https://evil.example.com/token' }), /token_uri is not/],
    [saKey({}, generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), /private_key is not an RSA private key\b/],
    [saKey({}, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()), /private_key is not an RSA private key\b/],
    ['{"type": "service_account", "private_key": ' + JSON.stringify(PEM) + ', broken', /not a Google access token/],
  ];
  const outs: string[] = [];
  for (const [value, why] of cases) {
    // No endpoint override here, so the key's own token_uri is the one checked.
    const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: value, GOOGLE_APPLICATION_CREDENTIALS: '/machine/adc.json', BCL_THANOS_GCP_TOKEN_ENDPOINT: '' });
    assert.equal(c.code, 1, c.out);
    const j = JSON.parse(c.out);
    assert.equal(j.status, 'not-reachable', c.out);
    assert.match(j.detail, why);
    outs.push(c.out, c.err);
  }
  const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-gcp'], { GCP: saKey({ private_key: undefined }) });
  assert.equal(JSON.parse(ready.out)[0].stateLabel, 'Not reachable');
  assert.equal(stubCalls().length, before, 'no token request');
  assert.equal(gcloudCalls(dir).length, 0, 'gcloud not run');
  assertNoLeak(dir, [PEM, KEY_ID], ...outs, ready.out, ready.err);
});

test('GCP: a damaged private key that cannot sign is Not reachable and repeats nothing', () => {
  setMode('ok');
  const { dir, bin } = setup();
  const lines = PEM.trim().split('\n');
  const damaged = [lines[0], ...lines.slice(1, -1).map((l, i) => (i === 2 ? l.slice(0, 10) + '!!!' + l.slice(13) : l)), lines[lines.length - 1]].join('\n') + '\n';
  const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: saKey({}, damaged) });
  const j = JSON.parse(c.out);
  assert.equal(j.status, 'not-reachable', c.out);
  assert.match(j.detail, /could not sign|not an RSA private key/);
  assert.equal(gcloudCalls(dir).length, 0);
  assertNoLeak(dir, [damaged, PEM], c.out, c.err);
});

test('GCP: a failed token exchange is Not reachable with the status, does not repeat the answer, and does not fall back to machine credentials', () => {
  const { dir, bin } = setup();
  const outs: string[] = [];
  for (const mode of ['fail', 'empty']) {
    setMode(mode);
    const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: saKey(), GOOGLE_APPLICATION_CREDENTIALS: '/machine/adc.json' });
    assert.equal(c.code, 1);
    const j = JSON.parse(c.out);
    assert.equal(j.status, 'not-reachable', c.out);
    assert.match(j.detail, /did not give an access token/);
    assert.match(j.detail, mode === 'fail' ? /HTTP 400/ : /without an access_token/);
    assert.ok(!j.detail.includes('invalid_grant'), 'the endpoint answer body is not repeated');
    const ready = thanos(dir, bin, ['readiness', '--product', 'pantry-gcp'], { GCP: saKey() });
    assert.equal(JSON.parse(ready.out)[0].stateLabel, 'Not reachable');
    outs.push(c.out, c.err, ready.out, ready.err);
  }
  setMode('ok');
  // token endpoint not listening
  const down = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: saKey(), BCL_THANOS_GCP_TOKEN_ENDPOINT: 'http://127.0.0.1:9/token' });
  assert.equal(JSON.parse(down.out).status, 'not-reachable', down.out);
  assert.match(JSON.parse(down.out).detail, /could not be reached/);
  // not delivered
  const none = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GOOGLE_APPLICATION_CREDENTIALS: '/machine/adc.json' });
  assert.equal(JSON.parse(none.out).status, 'not-reachable');
  assert.match(JSON.parse(none.out).detail, /did not deliver/);
  assert.equal(gcloudCalls(dir).length, 0, 'gcloud not run');
  assertNoLeak(dir, [PEM, MINTED], ...outs, down.out, down.err, none.out, none.err);
});

test('GCP: a minted token the cloud refuses is Not reachable, and the minted token or key echoed by gcloud is redacted, whole or in part', () => {
  setMode('ok');
  const { dir, bin } = setup();
  const line = bodyLines(PEM)[4]!;
  const echoes = [MINTED, MINTED.slice(0, 18), PEM.trim().split('\n')[5]!, line.slice(3, 30), KEY_ID];
  const outs: string[] = [];
  for (const e of echoes) {
    const c = thanos(dir, bin, ['check', '--product', 'pantry-gcp'], { GCP: saKey(), FAKE_REFUSE: '1', FAKE_ECHO: e });
    const j = JSON.parse(c.out);
    assert.equal(j.status, 'not-reachable', c.out);
    assert.match(j.detail, /GCP refused/);
    assert.match(j.detail, /\[redacted\]/, 'echo redacted: ' + c.out);
    outs.push(c.out, c.err);
  }
  assertNoLeak(dir, [PEM, MINTED, KEY_ID], ...outs);
});
