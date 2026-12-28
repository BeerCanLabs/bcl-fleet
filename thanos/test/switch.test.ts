// "Let Thanos create and deploy": when it is not recorded as on, no command creates, deploys or sets up CI/CD, and
// nothing is written. The cloud CLI is a stand-in that records what it was asked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../src/provision.ts';
import { deploy } from '../src/deploy.ts';
import { deployInTurn } from '../src/deploy-in-turn.ts';
import { createCicdJob } from '../src/cicd-job.ts';
import { previewUp, setPreviewSettings } from '../src/previews.ts';
import { validateEnvironment, writeEnvironment, writeInfra } from '../src/record.ts';
import { pushSwitch, switchPath, ThanosOff, writeSwitch } from '../src/switch.ts';

const CLI = fileURLToPath(new URL('../cli.ts', import.meta.url));
const SHA = 'a'.repeat(40);
const env = (cloud: 'aws' | 'gcp') => validateEnvironment({
  product: 'notes', cloud, account: cloud === 'aws' ? '123456789012' : 'my-project-1', region: cloud === 'aws' ? 'us-east-1' : 'us-central1',
  environment: 'test', credentialRef: cloud + '-default', ...(cloud === 'aws' ? { allowedFrom: ['203.0.113.7/32'] } : {}),
}).record!;

const raw = (dir: string, text: string) => { mkdirSync(join(dir, 'environments', 'notes'), { recursive: true }); writeFileSync(switchPath(dir, 'notes'), text); };
const ADMIN = /fleet admin/;
const OFF: Array<[string, (dir: string) => unknown, RegExp]> = [
  ['not recorded', () => undefined, /not recorded.*fleet setup, "Let Thanos create and deploy"/s],
  ['not answered', (d) => writeSwitch(d, { product: 'notes', thanos: 'unanswered', deploy: true }), /no fleet admin has said yet.*fleet setup, "Let Thanos create and deploy"/s],
  ['off', (d) => writeSwitch(d, { product: 'notes', thanos: 'off', deploy: true }), /not allowed to create and deploy.*fleet setup, "Let Thanos create and deploy"/s],
  ['settings the portal could not read', (d) => writeSwitch(d, { product: 'notes', thanos: 'unreadable', deploy: true }), /Product Portal could not read.*fleet admin/s],
  ['unreadable', (d) => raw(d, '{"product":"notes","thanos":"on"'), /cannot be read/],
  ['another product', (d) => raw(d, '{"product":"shop","thanos":"on","deploy":true}'), /not valid/],
  ['a value nobody writes', (d) => raw(d, '{"product":"notes","thanos":true,"deploy":true}'), /not valid/],
  ['deploys off for the product', (d) => writeSwitch(d, { product: 'notes', thanos: 'on', deploy: false }), /deploys are off for notes \(deploy\.enabled\).*product owner/s],
];

function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) out[join(f.parentPath, f.name)] = readFileSync(join(f.parentPath, f.name), 'utf8');
  return out;
}

async function recorded(cloud: 'aws' | 'gcp', built = true): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-switch-'));
  await writeEnvironment(dir, env(cloud));
  await setPreviewSettings(dir, 'notes', { enabled: true });
  if (built) await writeInfra(dir, { product: 'notes', environment: 'test', cloud, stack: 'database-website', resources: [{ kind: 'x', name: 'y' }], appliedAt: new Date().toISOString() });
  return dir;
}

/** A cloud CLI on the PATH that writes down every call and answers nothing. */
function fakeCloud(): { path: string; calls: () => string } {
  const bin = mkdtempSync(join(tmpdir(), 'thanos-switch-bin-'));
  const log = join(bin, 'calls.log');
  for (const f of ['aws', 'gcloud', 'terraform', 'docker', 'crane']) { writeFileSync(join(bin, f), `#!/bin/bash\necho "${f} $*" >> ${log}\necho '{}'\n`); chmodSync(join(bin, f), 0o755); }
  return { path: bin + ':' + process.env.PATH, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

const cli = (dir: string, path: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync(process.execPath, [CLI, ...args, '--product', 'notes', '--state-dir', dir], { encoding: 'utf8', input: '', env: { PATH: path, HOME: dir, ...extra } });

for (const [name, write, says] of OFF) {
  test(`switch ${name}: every command that creates, deploys or sets up CI/CD refuses, writes nothing and says where to turn it on`, async () => {
    for (const cloud of ['aws', 'gcp'] as const) {
      const dir = await recorded(cloud);
      await write(dir);
      const before = files(dir);
      const never = async () => { throw new Error('the cloud was asked'); };
      const base = { stateDir: dir, env: env(cloud), sha: SHA, allowRealCloud: true };
      const refused = (e: unknown) => e instanceof ThanosOff && /nothing was changed/.test(e.message) && says.test(e.message);
      await assert.rejects(apply(dir, env(cloud), { allowRealCloud: true }, never), refused);
      await assert.rejects(deploy(base, never), refused);
      await assert.rejects(deployInTurn(base, { testMinutes: 1, waitMinutes: 1 }, never), refused);
      if (cloud === 'aws') await assert.rejects(previewUp({ ...base, pr: 5 }, never), refused); // Google Cloud has no previews yet
      await assert.rejects(createCicdJob(dir, env(cloud), { repo: 'acme/notes', branch: 'main', allowRealCloud: true }, never), refused);
      assert.deepEqual(files(dir), before, cloud + ': nothing was written');
    }
    const dir = await recorded('aws');
    await write(dir);
    const before = files(dir);
    const fake = fakeCloud();
    for (const args of [['apply'], ['deploy', '--sha', SHA], ['deploy', '--sha', SHA, '--take-turn'], ['deploy-build', '--build-id', 'p:1', '--build-project', 'p'], ['preview', 'up', '--pr', '5', '--sha', SHA], ['cicd', '--create', '--repo', 'acme/notes']]) {
      const r = cli(dir, fake.path, [...args, '--allow-real-cloud']);
      assert.notEqual(r.status, 0, args.join(' '));
      assert.match(r.stderr, says, args.join(' '));
    }
    assert.deepEqual(files(dir), before, 'nothing was written');
    assert.equal(fake.calls(), '', 'no cloud was asked');
    const show = cli(dir, fake.path, ['switch', 'show']);
    assert.equal(show.status, 1);
    assert.equal(JSON.parse(show.stdout).mayCreateAndDeploy, false);
  });
}

test('switch off: reading, planning and removing still work', async () => {
  const dir = await recorded('aws', false);
  await writeSwitch(dir, { product: 'notes', thanos: 'off', deploy: true });
  const fake = fakeCloud();
  for (const args of [['env', 'show'], ['plan'], ['cicd'], ['preview', 'list'], ['turn', 'show']]) {
    const r = cli(dir, fake.path, args);
    assert.doesNotMatch(r.stderr, /refused, and nothing was changed/, args.join(' '));
  }
  assert.equal(cli(dir, fake.path, ['plan']).status, 0);
  const destroy = cli(dir, fake.path, ['destroy', '--allow-real-cloud']);
  assert.doesNotMatch(destroy.stderr, /Let Thanos create and deploy/);
  const ready = cli(dir, fake.path, ['readiness']);
  assert.match(ready.stdout, /Not configured/);
});

test('switch off: data protection of an existing environment can still be turned off for a removal, and only then', async () => {
  const asked: string[] = [];
  const exec = async (_c: string, args: string[]) => { asked.push(args.join(' ')); return { code: 1, stdout: '', stderr: 'stop here', missing: false }; };
  for (const built of [true, false]) {
    const dir = await recorded('aws', built);
    const kept = { ...env('aws'), protectData: true };
    await writeSwitch(dir, { product: 'notes', thanos: 'off', deploy: false });
    asked.length = 0;
    let error: unknown;
    try { await apply(dir, kept, { allowRealCloud: true, allowDelete: true }, exec); } catch (e) { error = e; }
    assert.equal(error instanceof ThanosOff, !built);
    assert.equal(asked.length > 0, built);
  }
});

test('an agent run cannot record an environment; a person at the command line can', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-switch-'));
  const args = ['env', 'set', '--cloud', 'local', '--environment', 'test'];
  const agent = cli(dir, process.env.PATH!, args, { FACTORY_RUN_TOKEN: 'x' });
  assert.equal(agent.status, 1);
  assert.match(agent.stderr, ADMIN);
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(cli(dir, process.env.PATH!, args).status, 0);
});

test('switch: the command line shows and copies it, and has no way to change it', async () => {
  const dir = await recorded('aws');
  await writeSwitch(dir, { product: 'notes', thanos: 'on', deploy: true });
  const before = files(dir);
  const fake = fakeCloud();
  assert.equal(JSON.parse(cli(dir, fake.path, ['switch', 'show']).stdout).mayCreateAndDeploy, true);
  for (const sub of ['set', 'on', 'enable']) assert.equal(cli(dir, fake.path, ['switch', sub]).status, 2);
  assert.equal(cli(dir, fake.path, ['switch', 'push']).status, 0);
  assert.match(fake.calls(), /aws s3 cp \S+environments\/notes\/switch\.json s3:\/\/bcl-notes-test-fleet-state\/environments\/notes\/switch\.json/);
  assert.deepEqual(files(dir), before);
});

test('switch: "off" is copied to the CI/CD job too, and a copy that fails is said', async () => {
  const calls: string[] = [];
  for (const [cloud, want] of [['aws', /^s3 cp .* s3:\/\/bcl-notes-test-fleet-state\/environments\/notes\/switch\.json/], ['gcp', /^storage cp .* gs:\/\/bcl-notes-test-fleet-state\/environments\/notes\/switch\.json/]] as const) {
    const dir = await recorded(cloud);
    await writeSwitch(dir, { product: 'notes', thanos: 'off', deploy: true });
    assert.equal(await pushSwitch(dir, env(cloud), async (_c, a) => { calls.push(a.join(' ')); return { code: 0, stdout: '', stderr: '', missing: false }; }), undefined);
    assert.match(calls.pop()!, want);
    assert.match((await pushSwitch(dir, env(cloud), async () => ({ code: 1, stdout: '', stderr: 'denied', missing: false })))!, /CI\/CD job does not have it: denied/);
  }
});
