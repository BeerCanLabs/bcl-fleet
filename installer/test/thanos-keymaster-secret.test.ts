// Thanos's cloud credential declared in the fleet definition, and reported by install and status
// (docs/thanos-environments.md, "Thanos's cloud credential declared for the factory harness").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { buildDefinition, loadPublishedDefinition } from '../src/definition.ts';
import { keymasterVariableNames } from '../../thanos/src/credentials.ts';
import { tempHome, withFactory, captureIo } from './helpers.ts';
import type { FakeFactory } from './fake-factory.ts';
import { requestBody } from '../src/factory.ts';

function factoryRequest(base: string) {
  return async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method, headers: { authorization: 'Bearer test-token', ...requestBody(body).headers },
      body: requestBody(body).body,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
}

const GCP = [
  { id: 'vertex', cloud: 'gcp', native: true, configured: true },
  { id: 'bedrock', cloud: 'aws', native: false, configured: false },
];
const AWS = [
  { id: 'bedrock', cloud: 'aws', native: true, configured: true },
  { id: 'vertex', cloud: 'gcp', native: false, configured: false },
];

function env() {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: `${home}/no-deployments` };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const result = await installFleet({ factoryUrl: url, token: 'test-token', env: e, io: { say: (t) => lines.push(t), err: (t) => lines.push(t) } });
  return { code: result.code, out: lines.join('\n') };
}

async function status(url: string, e: NodeJS.ProcessEnv, extra: string[] = []) {
  const io = captureIo();
  const code = await runFleet(['status', '--url', url, ...extra], io.io, { env: e, request: factoryRequest(url) });
  return { code, out: io.stdout + io.stderr };
}

const thanos = (f: FakeFactory) => f.agents.get('acme-thanos') as (undefined | { requires?: string[]; credentials: string[]; missingCredentials?: string[] });

test('the fleet definition declares Thanos cloud credentials AWS_ROLE and GCP, names only, in the names Thanos reads for keymaster: references', () => {
  for (const def of [buildDefinition({ commit: 'f6ad28e02a5417007c0100ab3debd32bb85b40ae' }), loadPublishedDefinition()]) {
    const refs = def.roles.find((r) => r.role === 'thanos')!.secretRefs.map((s) => s.name);
    assert.ok(refs.includes('AWS_ROLE'), `thanos secretRefs ${refs.join(', ')} include AWS_ROLE`);
    assert.ok(refs.includes('GCP'), `thanos secretRefs ${refs.join(', ')} include GCP`);
    for (const n of ['AWS_ROLE', 'GCP']) assert.match(n, /^[A-Z][A-Z0-9_]{0,127}$/, 'ENV-style, as the factory Keymaster requires');
    assert.ok(refs.includes('github-app-thanos-id') && refs.includes('github-app-thanos-private-key'));
    for (const r of def.roles.filter((x) => x.role !== 'thanos')) {
      assert.ok(!r.secretRefs.some((s) => s.name === 'AWS_ROLE' || s.name === 'GCP'), `${r.role} does not declare Thanos's cloud credentials`);
    }
  }
  assert.ok(keymasterVariableNames('keymaster:acme-thanos/aws-role').includes('AWS_ROLE'));
  assert.ok(keymasterVariableNames('keymaster:acme-thanos/gcp').includes('GCP'));
});

test('install on a factory in AWS reports that Thanos does not declare AWS_ROLE, as an open step, and writes nothing to Keymaster', async () => {
  await withFactory({ cloudProviders: AWS, realKeymasterShapes: true }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.match(out, /Thanos cloud credentials in Keymaster \(factory in AWS\)/);
    assert.match(out, /not declared\s+acme-thanos\s+AWS_ROLE\s+keymaster:acme-thanos\/aws-role/);
    assert.match(out, /upgrade the factory to an agent-factory that reads the credentials of adopted skills/);
    assert.doesNotMatch(out, /acme-thanos\s+GCP\s/);
    assert.equal(f.writes.filter((w) => w.path.includes('keymaster')).length, 0);
  });
});

test('install on a factory in GCP reports GCP for Thanos, not AWS_ROLE', async () => {
  await withFactory({ cloudProviders: GCP, realKeymasterShapes: true }, async (f) => {
    const { out } = await oneCommand(f.url, env());
    assert.match(out, /Thanos cloud credentials in Keymaster \(factory in GCP\)/);
    assert.match(out, /not declared\s+acme-thanos\s+GCP\s+keymaster:acme-thanos\/gcp/);
    assert.doesNotMatch(out, /acme-thanos\s+AWS_ROLE\s/);
  });
});

test('status: declared and stored, declared but not stored, and not declared', async () => {
  await withFactory({ cloudProviders: AWS, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    const t = thanos(f)!;
    let s = await status(f.url, e);
    assert.match(s.out, /not declared\s+acme-thanos\s+AWS_ROLE/);

    t.requires = ['AWS_ROLE'];
    t.missingCredentials = ['AWS_ROLE'];
    s = await status(f.url, e);
    assert.match(s.out, /declared, not stored\s+acme-thanos\s+AWS_ROLE/);
    assert.match(s.out, /his runs do not start/);

    t.missingCredentials = [];
    t.credentials = [...t.credentials, 'AWS_ROLE'];
    s = await status(f.url, e);
    assert.match(s.out, /declared and stored\s+acme-thanos\s+AWS_ROLE/);
    assert.match(s.out, /delivers it into his runs as AWS_ROLE/);

    const j = await status(f.url, e, ['--json']);
    const payload = JSON.parse(j.out.slice(j.out.indexOf('{')));
    assert.equal(payload.thanosCloudCredentials.checks[0].state, 'declared-stored');
    assert.equal(payload.thanosCloudCredentials.checks[0].name, 'AWS_ROLE');
  });
});

test('status: a credential only Thanos\'s skill declares stops no run, and a value not stored for him is not delivered', async () => {
  await withFactory({ cloudProviders: AWS, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    const t = thanos(f)!;

    // The factory lists the skill's declaration; his record gains the name only once a value is stored for him.
    t.requires = [];
    t.missingCredentials = ['AWS_ROLE'];
    let s = await status(f.url, e);
    assert.match(s.out, /declared, not stored\s+acme-thanos\s+AWS_ROLE/);
    assert.match(s.out, /His runs start without it/);
    assert.doesNotMatch(s.out, /his runs do not start/);

    t.missingCredentials = [];
    t.credentials = [...t.credentials, 'AWS_ROLE'];
    s = await status(f.url, e);
    assert.match(s.out, /declared, not stored\s+acme-thanos\s+AWS_ROLE/);
    assert.match(s.out, /it has not been stored for acme-thanos/);
  });
});

test('each deploy skill declares the cloud credential of its cloud', async () => {
  const { readFileSync } = await import('node:fs');
  const skill = (id: string) => readFileSync(new URL(`../../skills/${id}/skill.yaml`, import.meta.url), 'utf8');
  assert.match(skill('aws-deploy'), /credentials:\n\s+- name: AWS_ROLE\n/);
  assert.match(skill('cloud-deploy'), /credentials:\n\s+- name: GCP\n/);
});

test('status when the factory cloud is unknown reports both cloud credentials', async () => {
  await withFactory({ cloudProvidersStatus: 503, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    const s = await status(f.url, e);
    assert.match(s.out, /Thanos cloud credentials in Keymaster \(factory cloud unknown, so both\)/);
    assert.match(s.out, /acme-thanos\s+AWS_ROLE\s/);
    assert.match(s.out, /acme-thanos\s+GCP\s/);
  });
});

test('a definition saved by an earlier install, without Thanos cloud credentials, is read with them', async () => {
  await withFactory({ cloudProviders: AWS, realKeymasterShapes: true }, async (f) => {
    const e = env();
    await oneCommand(f.url, e);
    const { readdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const files: string[] = [];
    const walk = (d: string) => { for (const x of readdirSync(d, { withFileTypes: true })) { const p = join(d, x.name); if (x.isDirectory()) walk(p); else files.push(p); } };
    walk(e.BCL_FLEET_HOME);
    const saved = files.filter((p) => /definitions\//.test(p));
    assert.ok(saved.length, `saved definition in ${files.join(', ')}`);
    for (const p of saved) {
      const d = JSON.parse(readFileSync(p, 'utf8'));
      for (const r of d.roles) if (r.role === 'thanos') r.secretRefs = r.secretRefs.filter((x: { name: string }) => x.name !== 'AWS_ROLE' && x.name !== 'GCP');
      writeFileSync(p, JSON.stringify(d, null, 2));
    }
    const s = await status(f.url, e);
    assert.match(s.out, /acme-thanos\s+AWS_ROLE\s/);
  });
});

// Review of PR #173 (docs/thanos-environments.md, "Review of PR #173"): a declared credential whose Keymaster read failed.
test('status and upgrade: Thanos declares AWS_ROLE but the Keymaster read fails, so the state is could not confirm, not declared but not stored', async () => {
  const { createServer } = await import('node:http');
  await withFactory({ cloudProviders: AWS, realKeymasterShapes: true }, async (f) => {
    let keymasterStatus = 0;
    const proxy = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks);
      if (keymasterStatus && req.method === 'GET' && /\/keymaster\/agents\/acme-thanos\/credentials$/.test(req.url ?? '')) {
        res.writeHead(keymasterStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'refused' }));
        return;
      }
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !['host', 'connection', 'content-length'].includes(k)) headers[k] = v;
      const r = await fetch(`${f.url}${req.url}`, { method: req.method, headers, body: body.length ? body : undefined });
      let text = await r.text();
      if (r.status === 200 && req.method === 'GET' && /\/registry\/agents\/acme-thanos$/.test(req.url ?? '')) {
        text = JSON.stringify({ ...JSON.parse(text), requires: ['AWS_ROLE'], ungated: ['AWS_ROLE'], gated: [] });
      }
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(text);
    });
    await new Promise<void>((ok) => proxy.listen(0, '127.0.0.1', () => ok()));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      const e = env();
      await oneCommand(url, e);
      const t = thanos(f)!;
      t.credentials = [...t.credentials, 'AWS_ROLE'];
      let s = await status(url, e);
      assert.match(s.out, /declared and stored\s+acme-thanos\s+AWS_ROLE/);
      for (const code of [401, 403, 404, 500]) {
        keymasterStatus = code;
        s = await status(url, e);
        assert.match(s.out, /could not confirm\s+acme-thanos\s+AWS_ROLE/, `Keymaster HTTP ${code}: ${s.out}`);
        assert.doesNotMatch(s.out, /declared, not stored\s+acme-thanos\s+AWS_ROLE/, `Keymaster HTTP ${code}`);
        assert.doesNotMatch(s.out, /open step: \d+ Thanos cloud credential/);
      }
      keymasterStatus = 403;
      const j = await status(url, e, ['--json']);
      const payload = JSON.parse(j.out.slice(j.out.indexOf('{')));
      assert.equal(payload.thanosCloudCredentials.checks[0].state, 'unconfirmed');
      assert.equal(payload.thanosCloudCredentials.openSteps.length, 0);
      const io = captureIo();
      await runFleet(['upgrade', '--url', url, '--yes'], io.io, { env: e, request: factoryRequest(url) });
      assert.match(io.stdout + io.stderr, /could not confirm\s+acme-thanos\s+AWS_ROLE/);
      // Keymaster answers again and lists no value: declared, not stored, as before.
      keymasterStatus = 0;
      t.credentials = t.credentials.filter((n) => n !== 'AWS_ROLE');
      t.missingCredentials = ['AWS_ROLE'];
      s = await status(url, e);
      assert.match(s.out, /declared, not stored\s+acme-thanos\s+AWS_ROLE/);
    } finally {
      await new Promise<void>((ok) => { proxy.close(() => ok()); proxy.closeAllConnections(); });
    }
  });
});
