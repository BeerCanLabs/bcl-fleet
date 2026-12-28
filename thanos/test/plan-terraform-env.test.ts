// Review of PR #176 (docs/thanos-environments.md, "Review of PR #176"): during plan, Terraform gets the resolved
// Keymaster credential and none of the machine's Google credentials. Keys and tokens here are generated or fake.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { switchedOn } from './switched-on.ts';

const cli = join(import.meta.dirname, '..', 'cli.ts');
const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-plan-tf-')));
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const MINTED = 'minted-fake-access-token-from-local-stub-5T';
const RAW_TOKEN = 'fake-gcp-access-token-held-in-keymaster-9Z';
const SA = JSON.stringify({ type: 'service_account', project_id: 'my-project-1', private_key_id: 'fakeprivatekeyid01', private_key: PEM, client_email: 'thanos@my-project-1.iam.gserviceaccount.com', token_uri: 'https://oauth2.googleapis.com/token' });

let stub: ChildProcess;
let stubPort = 0;
const stubDir = tmp();

before(async () => {
  const portFile = join(stubDir, 'port');
  const src = join(stubDir, 'stub.mjs');
  writeFileSync(src, "import http from 'node:http';\nimport fs from 'node:fs';\nhttp.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ access_token: '" + MINTED + "', expires_in: 3599, token_type: 'Bearer' })); }); }).listen(0, '127.0.0.1', function () { fs.writeFileSync(process.env.PORTFILE, String(this.address().port)); });\n");
  stub = spawn(process.execPath, [src], { env: { ...process.env, PORTFILE: portFile }, stdio: 'ignore' });
  for (let i = 0; i < 100 && !stubPort; i++) {
    try { stubPort = Number(readFileSync(portFile, 'utf8')); } catch { /* not there yet */ }
    // The file is empty for a moment before the port is in it, so wait then too.
    if (!stubPort) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(stubPort, 'token stub started');
});
after(() => { stub?.kill(); });

function fakes(dir: string): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'gcloud'), [
    '#!/usr/bin/env node',
    'const a = process.argv.slice(2);',
    "if (a[0] === 'projects' && a[1] === 'describe') {",
    '  const t = process.env.CLOUDSDK_AUTH_ACCESS_TOKEN;',
    '  if ((t === ' + JSON.stringify(MINTED) + ' || t === ' + JSON.stringify(RAW_TOKEN) + ") && a[2] === 'my-project-1') { console.log('my-project-1'); process.exit(0); }",
    "  console.error('ERROR: refused'); process.exit(1);",
    '}',
    "if (a[0] === 'auth') { console.log('machine-token-from-gcloud'); process.exit(0); }",
    'process.exit(2);',
  ].join('\n'));
  writeFileSync(join(bin, 'terraform'), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const e = process.env;',
    "const sub = process.argv.slice(2).find((x) => !x.startsWith('-')) || '';",
    "const keys = ['GOOGLE_APPLICATION_CREDENTIALS', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE', 'GOOGLE_CREDENTIALS', 'GOOGLE_CLOUD_KEYFILE_JSON', 'GCLOUD_KEYFILE_JSON'];",
    "const rec = { sub, oauth: e.GOOGLE_OAUTH_ACCESS_TOKEN || '', meta: e.GCE_METADATA_HOST || '', metaIp: e.GCE_METADATA_IP || '' };",
    "for (const k of keys) rec[k] = e[k] || '';",
    "fs.appendFileSync(e.TF_LOG, JSON.stringify(rec) + '\\n');",
    'process.exit(0);',
  ].join('\n'));
  chmodSync(join(bin, 'gcloud'), 0o755);
  chmodSync(join(bin, 'terraform'), 0o755);
  return bin;
}

const MACHINE = {
  GOOGLE_APPLICATION_CREDENTIALS: '/machine/adc.json',
  CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: '/machine/override.json',
  GOOGLE_CREDENTIALS: '/machine/creds.json',
  GOOGLE_CLOUD_KEYFILE_JSON: '/machine/keyfile.json',
  GCLOUD_KEYFILE_JSON: '/machine/gcloud-keyfile.json',
  GCE_METADATA_HOST: 'metadata.google.internal',
};

function thanos(dir: string, bin: string, args: string[], extra: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = { ...process.env, ...MACHINE, PATH: bin + ':' + process.env.PATH, TF_LOG: join(dir, 'tf.log'), BCL_THANOS_GCP_TOKEN_ENDPOINT: 'http://127.0.0.1:' + stubPort + '/token', ...extra };
  for (const k of ['GCP', 'CLOUDSDK_AUTH_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN']) if (!(k in extra)) delete env[k];
  const r = spawnSync(process.execPath, [cli, ...args, '--state-dir', join(dir, 'state')], { env, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function tfCalls(dir: string): Array<Record<string, string>> {
  try { return readFileSync(join(dir, 'tf.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function checkTerraform(dir: string, expectedToken: string) {
  const calls = tfCalls(dir);
  assert.ok(calls.some((c) => c.sub === 'init'), 'terraform init ran');
  assert.ok(calls.some((c) => c.sub === 'validate'), 'terraform validate ran');
  for (const c of calls) {
    assert.equal(c.oauth, expectedToken, 'terraform ' + c.sub + ' token');
    assert.equal(c.meta, '127.0.0.1:9', 'terraform ' + c.sub + ' metadata host');
    for (const k of Object.keys(MACHINE)) if (k !== 'GCE_METADATA_HOST') assert.equal(c[k], '', 'terraform ' + c.sub + ' must not see ' + k);
  }
  return calls;
}

function setup() {
  const dir = tmp();
  const bin = fakes(dir);
  const r = thanos(dir, bin, ['env', 'set', '--product', 'pantry-gcp', '--cloud', 'gcp', '--account', 'my-project-1', '--region', 'us-central1', '--environment', 'test', '--credential-ref', 'keymaster:thanos/gcp']);
  assert.equal(r.code, 0, r.err);
  return { dir, bin };
}

test('plan: Terraform gets the token minted from a Keymaster service-account key, and none of the machine Google credentials', () => {
  const { dir, bin } = setup();
  const r = thanos(dir, bin, ['plan', '--product', 'pantry-gcp'], { GCP: SA });
  assert.equal(JSON.parse(r.out).credential.status, 'reachable', r.out + r.err);
  const calls = checkTerraform(dir, MINTED);
  assert.ok(calls.some((c) => c.sub === 'plan'), 'terraform plan ran');
});

test('plan: Terraform gets a Keymaster raw access token, and none of the machine Google credentials', () => {
  const { dir, bin } = setup();
  const r = thanos(dir, bin, ['plan', '--product', 'pantry-gcp'], { GCP: RAW_TOKEN });
  assert.equal(JSON.parse(r.out).credential.status, 'reachable', r.out + r.err);
  const calls = checkTerraform(dir, RAW_TOKEN);
  assert.ok(calls.some((c) => c.sub === 'plan'), 'terraform plan ran');
});

test('plan: when the Keymaster credential is not delivered, Terraform init and validate see no machine Google credentials', () => {
  const { dir, bin } = setup();
  const r = thanos(dir, bin, ['plan', '--product', 'pantry-gcp']);
  assert.equal(JSON.parse(r.out).credential.status, 'not-reachable', r.out + r.err);
  const calls = checkTerraform(dir, '');
  assert.ok(!calls.some((c) => c.sub === 'plan'), 'terraform plan not run against GCP');
});
