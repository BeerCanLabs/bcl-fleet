// Who may reach a test environment on AWS, and data protection (docs/thanos-environments.md section 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deploy } from '../src/deploy.ts';
import type { Exec } from '../src/exec.ts';
import { previewEnv, previewUp } from '../src/previews.ts';
import { apply, destroy, plan } from '../src/provision.ts';
import { addressRange, readInfra, validateEnvironment, writeInfra, type EnvironmentRecord } from '../src/record.ts';
import { awsTemplate } from '../templates/aws.ts';
import { gcpTerraform } from '../templates/gcp.ts';
import { switchedOn } from './switched-on.ts';

const tmp = () => switchedOn(mkdtempSync(join(tmpdir(), 'thanos-profile-')));
const env = (over: Record<string, unknown> = {}): EnvironmentRecord => {
  const { record, errors } = validateEnvironment({ product: 'notes', cloud: 'aws', account: '123456789012', region: 'us-east-1', environment: 'test', credentialRef: 'aws-default', ...over });
  assert.deepEqual(errors, []);
  return record!;
};
const gcp = (over: Record<string, unknown> = {}) => env({ cloud: 'gcp', account: 'my-project-1', region: 'us-central1', credentialRef: 'gcp-default', ...over });
const real = { allowRealCloud: true };
const site = { domain: 'notes.example.com', hostedZone: 'Z0123456789ABC' };
const fixture = (name: string) => readFileSync(join(import.meta.dirname, 'fixtures', name), 'utf8');
const resources = (e: EnvironmentRecord, opts = {}) => awsTemplate(e, opts).Resources as Record<string, any>;

function cloud(zone: object = { Name: 'example.com.', Config: { PrivateZone: false } }) {
  const state = { status: '', fail: '' };
  /** What the last update that worked left the stack with. */
  let outputs: Array<{ OutputKey: string; OutputValue: unknown }> = [];
  const calls: string[] = [];
  const templates: Array<Record<string, any>> = [];
  const exec: Exec = async (cmd, args) => {
    const a = args.join(' ');
    calls.push(`${cmd} ${a}`);
    const ok = (stdout = '{}') => ({ code: 0, stdout, stderr: '', missing: false });
    if (a.startsWith('sts')) return ok('{"Account":"123456789012"}');
    if (a.startsWith('route53 get-hosted-zone')) return ok(JSON.stringify({ HostedZone: zone }));
    if (a.startsWith('cloudformation delete-stack')) state.status = 'gone';
    if (a.startsWith('cloudformation describe-stacks')) return state.status !== 'gone' && (templates.length || state.status) ? ok(JSON.stringify({ Stacks: [{ StackName: 'bcl-notes-test', Outputs: outputs, StackStatus: state.status || 'CREATE_COMPLETE', Tags: [{ Key: 'bcl:owner', Value: 'notes/test' }] }] })) : { code: 255, stdout: '', stderr: 'Stack does not exist', missing: false };
    if (a.startsWith('cloudformation deploy')) {
      templates.push(JSON.parse(readFileSync(args[args.indexOf('--template-file') + 1]!, 'utf8')));
      if (state.fail) return { code: 255, stdout: '', stderr: state.fail, missing: false };
      if (!/^UPDATE/.test(state.status)) state.status = '';
      outputs = Object.entries(templates.at(-1)!.Outputs as Record<string, { Value: unknown }>).map(([OutputKey, o]) => ({ OutputKey, OutputValue: o.Value }));
    }
    return ok(a.includes('describe-stack-resources') ? '{"StackResources":[]}' : '{}');
  };
  return { calls, templates, exec, state };
}

test('AWS: with no allowed addresses, apply refuses before asking the cloud, plan says so, and nothing opens to everyone', async () => {
  const c = cloud();
  await assert.rejects(apply(tmp(), env(), real, c.exec), /no addresses may reach notes\/test yet.*does not open it to everyone.*--allow-from/s);
  assert.deepEqual(c.calls, []);
  const p = await plan(tmp(), env(), c.exec);
  assert.equal(p.failed, true);
  assert.match(p.notes.at(-1)!, /apply would refuse: no addresses/);
  assert.deepEqual(resources(env()).AppSecurityGroup.Properties.SecurityGroupIngress, []);
});

test('AWS: only the allowed addresses are let in, and each is a range AWS keeps as written', async () => {
  const e = env({ allowedFrom: '203.0.113.7, 198.51.100.99/24,203.0.113.7/32' });
  assert.deepEqual(e.allowedFrom, ['203.0.113.7/32', '198.51.100.0/24']);
  const c = cloud();
  await apply(tmp(), e, real, c.exec);
  assert.deepEqual(c.templates[0]!.Resources.AppSecurityGroup.Properties.SecurityGroupIngress.map((r: any) => r.CidrIp), e.allowedFrom);
  for (const bad of ['0.0.0.0/0', '0.0.0.0/1', '128.0.0.0/1', '10.0.0.0/7', '1.2.3', '1.2.3.256', '::/0', '1.2.3.4/33', 'anywhere']) assert.equal(addressRange(bad), undefined, bad);
  assert.match(validateEnvironment({ ...e, allowedFrom: ['203.0.113.7', '0.0.0.0/0'] }).errors.join(), /no wider than \/8/);
  assert.match(validateEnvironment({ ...gcp(), allowedFrom: '203.0.113.7' }).errors.join(), /only be set for an AWS environment/);
});

test('data protection protects the database; without it an environment is made as before', () => {
  const from = { allowedFrom: '203.0.113.7' };
  const [test_, prod] = [resources(env(from)).Database, resources(env({ ...from, protectData: true })).Database];
  assert.deepEqual([test_.DeletionPolicy, test_.UpdateReplacePolicy, test_.Properties.DeletionProtection, test_.Properties.BackupRetentionPeriod], ['Delete', undefined, false, 1]);
  assert.deepEqual([prod.DeletionPolicy, prod.UpdateReplacePolicy, prod.Properties.DeletionProtection, prod.Properties.BackupRetentionPeriod], ['Snapshot', 'Snapshot', true, 14]);
  assert.deepEqual(awsTemplate(env({ ...from, protectData: false })), awsTemplate(env(from)));
  const [g, gp] = [gcpTerraform(gcp()), gcpTerraform(gcp({ protectData: true }))];
  assert.match(g, /backup_configuration \{ enabled = false \}/);
  assert.doesNotMatch(g, /deletion_protection_enabled|deletion_protection\s*= true/);
  assert.match(gp, /deletion_protection = true[\s\S]*deletion_protection_enabled = true[\s\S]*point_in_time_recovery_enabled = true[\s\S]*retained_backups = 14/);
});

test('with data protection on, the AWS template has HTTPS only, backups and deletion protection, all from the one setting', () => {
  const r = resources(env({ allowedFrom: '203.0.113.7', protectData: true, ...site }));
  const of = (type: string) => Object.values(r).filter((x) => x.Type === type);
  // One way in: the HTTPS listener, with the certificate for the domain.
  const listeners = of('AWS::ElasticLoadBalancingV2::Listener');
  assert.deepEqual(listeners.map((l) => [l.Properties.Protocol, l.Properties.Port, l.Properties.Certificates]), [['HTTPS', 443, [{ CertificateArn: { Ref: 'Certificate' } }]]]);
  assert.match(listeners[0].Properties.SslPolicy, /TLS13-1-2/);
  assert.deepEqual([r.Certificate.Properties.DomainName, r.Certificate.Properties.DomainValidationOptions[0].HostedZoneId, r.DomainRecord.Properties.Name], [site.domain, site.hostedZone, site.domain]);
  // Only the allowed addresses reach the load balancer, only on 443, and only the load balancer reaches the app.
  assert.deepEqual(r.LoadBalancerSecurityGroup.Properties.SecurityGroupIngress, [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '203.0.113.7/32' }]);
  assert.deepEqual(r.AppSecurityGroup.Properties.SecurityGroupIngress, [{ IpProtocol: 'tcp', FromPort: { Ref: 'ContainerPort' }, ToPort: { Ref: 'ContainerPort' }, SourceSecurityGroupId: { 'Fn::GetAtt': ['LoadBalancerSecurityGroup', 'GroupId'] } }]);
  assert.equal(r.Service.Properties.LoadBalancers[0].TargetGroupArn.Ref, 'TargetGroup');
  assert.deepEqual([r.Database.Properties.BackupRetentionPeriod, r.Database.Properties.DeletionProtection, r.Database.DeletionPolicy], [14, true, 'Snapshot']);
  const guard = (x: Record<string, any>) => x.LoadBalancer.Properties.LoadBalancerAttributes.find((a: any) => a.Key === 'deletion_protection.enabled').Value;
  assert.deepEqual([guard(r), guard(resources(env({ allowedFrom: '203.0.113.7', protectData: true, ...site }), { deletable: true }))], ['true', 'false']);
  // Google Cloud: Cloud Run answers on an https address, and nothing else in the stack takes traffic from outside.
  const g = gcpTerraform(gcp({ protectData: true }));
  assert.match(g, /output "url" \{ value = google_cloud_run_v2_service\.app\.uri \}/);
  assert.match(g, /ipv4_enabled\s+= false/);
  assert.doesNotMatch(g, /google_compute_(forwarding_rule|global_forwarding_rule|target_http_proxy|firewall)|http:\/\//);
});

test('with data protection off, the templates are exactly what they were before HTTPS was added', () => {
  // Changed since on purpose: the Google connector's size, without which Google refuses it.
  assert.equal(JSON.stringify(awsTemplate(env({ allowedFrom: '203.0.113.7' })), null, 2) + '\n', fixture('aws-unprotected.json'));
  assert.equal(JSON.stringify(awsTemplate(env({ allowedFrom: '203.0.113.7', protectData: false, ...site })), null, 2) + '\n', fixture('aws-unprotected.json'), 'a recorded domain alone changes nothing');
  assert.equal(gcpTerraform(gcp()), fixture('gcp-unprotected.tf'));
});

test('data protection on AWS without a domain is refused before anything is asked of the cloud, except to remove the environment', async () => {
  const dir = tmp();
  const c = cloud();
  const e = env({ allowedFrom: '203.0.113.7', protectData: true });
  await assert.rejects(apply(dir, e, real, c.exec), /answers HTTPS only, and that needs a domain name.*--domain <name> --hosted-zone/s);
  assert.deepEqual(c.calls, []);
  // One made before HTTPS was part of the setting can still be taken down as it is.
  await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: 'x', status: 'ready' });
  await apply(dir, e, { ...real, allowDelete: true }, c.exec);
  assert.equal(c.templates[0]!.Resources.LoadBalancer, undefined);
  await destroy(dir, e, real, c.exec);
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ domain: 'notes.example.com' }, /go together/], [{ hostedZone: 'Z0123456789ABC' }, /go together/], [{ ...site, domain: 'https://notes.example.com/' }, /full name/], [{ ...site, domain: 'localhost' }, /full name/],
    [{ ...site, domain: '203.0.113.7' }, /full name/], [{ ...site, domain: 'a'.repeat(60) + '.example.com' }, /full name/], [{ ...site, hostedZone: 'x y' }, /hosted zone id/],
  ];
  for (const [over, why] of bad) assert.match(validateEnvironment({ ...e, ...over }).errors.join(), why, JSON.stringify(over));
  assert.match(validateEnvironment({ ...gcp(), ...site }).errors.join(), /only be set for an AWS environment/);
  assert.deepEqual([previewEnv(env({ allowedFrom: '203.0.113.7', protectData: true, ...site }), 7).domain, env({ ...site, domain: 'Notes.Example.com.' }).domain], [undefined, 'notes.example.com']);
});

test('a deploy behind the load balancer records the https address and drops the placeholder\'s command; before the apply it is as it was', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  const sha = 'b'.repeat(40);
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (u: URL) => { asked.push(String(u)); return new Response(JSON.stringify({ database: 'reachable', sha })); }) as typeof fetch;
  try {
    for (const [domain, url] of [['notes.example.com', 'https://notes.example.com/'], ['earlier.example.com', 'https://earlier.example.com/'], [undefined, 'http://203.0.113.50:8080/']] as const) {
      const dir = tmp();
      await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: 'x', status: 'ready', ...(domain ? { domain } : {}) });
      let registered = '';
      const exec: Exec = async (_c, args) => {
        const a = args.join(' ');
        if (a.includes('register-task-definition')) registered = args[args.indexOf('--cli-input-json') + 1]!;
        const out = a.includes('describe-task-definition') ? '{"taskDefinition":{"containerDefinitions":[{"image":"httpd","command":["sh","-c","placeholder"],"environment":[]}]}}'
          : a.includes('register-task-definition') ? '{"taskDefinition":{"taskDefinitionArn":"td:2"}}' : a.includes('list-tasks') ? '{"taskArns":["t"]}'
            : a.includes('describe-tasks') ? '{"tasks":[{"attachments":[{"details":[{"name":"networkInterfaceId","value":"eni"}]}]}]}' : a.includes('network-interfaces') ? '203.0.113.50' : '{}';
        return { code: 0, stdout: out, stderr: '', missing: false };
      };
      const r = await deploy({ stateDir: dir, env: e, sha, image: 'notes@sha256:1', ...real }, exec);
      assert.deepEqual([r.status, r.url], ['deployed', url]);
      assert.deepEqual(JSON.parse(registered).containerDefinitions, [{ image: 'notes@sha256:1', environment: [{ name: 'BUILD_SHA', value: sha }] }]);
    }
    assert.deepEqual(asked, ['https://notes.example.com/health', 'https://earlier.example.com/health', 'http://203.0.113.50:8080/health']);
  } finally { globalThis.fetch = realFetch; }
});

test('a hosted zone that cannot give a certificate is refused by plan and apply before anything is made', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  for (const [zone, why] of [[{ Name: 'example.org.' }, /is for example\.org, which does not hold notes\.example\.com/], [{ Name: 'ample.com.' }, /does not hold/], [{ Name: 'example.com.', Config: { PrivateZone: true } }, /is private/], [{}, /could not be read/]] as const) {
    const c = cloud(zone);
    await assert.rejects(apply(tmp(), e, real, c.exec), why);
    assert.ok(!c.calls.some((x) => /cloudformation deploy/.test(x)));
    const p = await plan(tmp(), e, c.exec);
    assert.equal(p.failed, true);
    assert.match(p.notes.join(), why);
  }
});

test('a protected environment whose first create fails is made again, or removed, without anyone clearing it by hand', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  for (const status of ['ROLLBACK_COMPLETE', 'ROLLBACK_FAILED', 'DELETE_FAILED']) {
    const dir = tmp();
    const c = cloud();
    c.state.fail = 'the address notes.example.com already exists';
    await assert.rejects(apply(dir, e, real, c.exec), /already exists/);
    assert.equal(c.templates.length, 1);
    assert.equal(c.templates[0]!.Resources.Database.Properties.DeletionProtection, false);
    c.state.fail = ''; c.state.status = status;
    await apply(dir, e, real, c.exec);
    assert.ok(c.calls.some((x) => /delete-stack/.test(x)), status);
    assert.equal((await readInfra(dir, 'notes', 'test'))?.domain, site.domain);
    const other = tmp();
    const d = cloud();
    d.state.fail = 'x';
    await assert.rejects(apply(other, e, real, d.exec), /x/);
    d.state.status = status;
    await destroy(other, e, real, d.exec);
    assert.equal(await readInfra(other, 'notes', 'test'), undefined);
  }
});

test('a missing or empty record never makes a protected environment that is running removable', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  for (const status of ['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE', 'DELETE_FAILED']) {
    const dir = tmp();
    const c = cloud();
    c.state.status = status;
    await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion/, status);
    // An apply from a new machine that fails leaves a record without a date.
    c.state.fail = 'AccessDenied';
    await assert.rejects(apply(dir, e, real, c.exec), /AccessDenied/);
    assert.equal((await readInfra(dir, 'notes', 'test'))?.appliedAt, '');
    await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion/, status);
    assert.ok(!c.calls.some((x) => /delete-stack|s3 rm/.test(x)), status);
  }
  const g = tmp();
  await writeInfra(g, { product: 'notes', environment: 'test', cloud: 'gcp', stack: 'database-website', resources: [], appliedAt: '', status: 'failed' });
  await assert.rejects(destroy(g, gcp({ protectData: true }), real, async () => { throw new Error('no cloud call expected'); }), /protected from deletion/);
});

test('removal from a machine whose record knows no load balancer keeps the one that is there and turns its protection off', async () => {
  const c = cloud();
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  await apply(tmp(), e, real, c.exec);
  const other = tmp();
  c.state.fail = 'AccessDenied';
  await assert.rejects(apply(other, e, real, c.exec), /AccessDenied/);
  assert.equal((await readInfra(other, 'notes', 'test'))?.domain, undefined);
  c.state.fail = '';
  await apply(other, e, { ...real, allowDelete: true }, c.exec);
  const last = c.templates.at(-1)!.Resources;
  assert.deepEqual([last.LoadBalancer?.Properties.LoadBalancerAttributes[0].Value, last.DomainRecord?.Properties.Name, last.Database.Properties.DeletionProtection], ['false', site.domain, false]);
  await destroy(other, e, real, c.exec);
});

test('removal keeps the domain of the last apply, whatever was recorded since', async () => {
  const dir = tmp();
  const c = cloud();
  await apply(dir, env({ allowedFrom: '203.0.113.7', protectData: true, ...site }), real, c.exec);
  const later = env({ allowedFrom: '203.0.113.7', protectData: true, domain: 'wrong.example.org', hostedZone: 'Z9999999999' });
  await apply(dir, later, { ...real, allowDelete: true }, c.exec);
  assert.deepEqual([c.templates.at(-1)!.Resources.DomainRecord.Properties.Name, c.templates.at(-1)!.Resources.DomainRecord.Properties.HostedZoneId], [site.domain, site.hostedZone]);
  await destroy(dir, later, real, c.exec);
});

test('an environment that had protection before HTTPS gets the load balancer unprotected first, and none when it is only being removed', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  const dir = tmp();
  const c = cloud();
  c.state.status = 'UPDATE_COMPLETE';
  const before = { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: '2026-12-27T00:00:00.000Z', status: 'ready' } as const;
  await writeInfra(dir, { ...before, resources: [] });
  assert.match((await plan(dir, e, c.exec)).notes.join(), /placeholder page after the apply until the next deploy/);
  await apply(dir, e, real, c.exec);
  assert.deepEqual(c.templates.map((t) => [t.Resources.Database.Properties.DeletionProtection, t.Resources.LoadBalancer.Properties.LoadBalancerAttributes[0].Value]), [[true, 'false'], [true, 'true']], 'the database never loses its protection');
  // The same environment before that apply: removing it does not depend on the recorded domain.
  const old = tmp();
  const o = cloud({ Name: 'example.org.' });
  o.state.status = 'UPDATE_ROLLBACK_COMPLETE';
  await writeInfra(old, { ...before, resources: [] });
  await apply(old, e, { ...real, allowDelete: true }, o.exec);
  assert.deepEqual(o.templates.map((t) => [t.Resources.LoadBalancer, t.Resources.Database.Properties.DeletionProtection]), [[undefined, false]]);
  await destroy(old, e, real, o.exec);
});

test('an environment with data protection is destroyed only after its protection was turned off, and a later apply turns it on again', async () => {
  const dir = tmp();
  const c = cloud();
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  await apply(dir, e, real, c.exec);
  const guards = (t: Record<string, any>) => [t.Resources.Database.Properties.DeletionProtection, t.Resources.LoadBalancer.Properties.LoadBalancerAttributes[0].Value];
  assert.deepEqual(c.templates.map(guards), [[false, 'false'], [true, 'true']], 'protected once everything exists, so a failed create can be cleaned up');
  c.templates.shift();
  await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion.*--allow-delete.*final snapshot/s);
  assert.equal(c.calls.some((x) => /delete-stack|s3 rm/.test(x)), false);
  await apply(dir, e, { ...real, allowDelete: true }, c.exec);
  assert.deepEqual([c.templates[1]!.Resources.Database.DeletionPolicy, c.templates[1]!.Resources.Database.Properties.DeletionProtection], ['Snapshot', false]);
  await apply(dir, e, real, c.exec);
  assert.equal((await readInfra(dir, 'notes', 'test'))?.deletable, undefined);
  await assert.rejects(destroy(dir, e, real, c.exec), /protected from deletion/);
  await apply(dir, e, { ...real, allowDelete: true }, c.exec);
  await destroy(dir, e, real, c.exec);
  assert.equal(await readInfra(dir, 'notes', 'test'), undefined);
  await assert.rejects(apply(dir, env({ allowedFrom: '203.0.113.7' }), { ...real, allowDelete: true }, c.exec), /only for an environment with data protection/);
});

test('data protection is a setting for data, not a kind of environment: pull requests and previews work as in any other', async () => {
  const e = env({ allowedFrom: '203.0.113.7', protectData: true, ...site });
  const dir = tmp();
  const c = cloud();
  // The deploy gets past every refusal to the infrastructure check.
  assert.match((await deploy({ stateDir: dir, env: e, sha: 'a'.repeat(40), pr: 7, image: 'x', ...real }, c.exec)).reason!, /is not created/);
  await assert.rejects(previewUp({ stateDir: dir, env: e, pr: 7, sha: 'a'.repeat(40), ...real }, c.exec), /previews are off/);
  // A preview never takes the protection over: it is removed again.
  assert.equal(previewEnv(e, 7).protectData, undefined);
  // No environment name is treated differently.
  for (const environment of ['prod', 'production']) assert.match((await deploy({ stateDir: dir, env: env({ allowedFrom: '203.0.113.7', environment }), sha: 'a'.repeat(40), pr: 7, image: 'x', ...real }, c.exec)).reason!, /is not created/);
});

test('env set keeps the addresses and the data protection it is not given, and never drops the protection of what exists', async () => {
  const dir = tmp();
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const args = ['env', 'set', '--state-dir', dir, '--product', 'notes', '--cloud', 'aws', '--account', '123456789012', '--region', 'us-east-1', '--environment', 'test', '--credential-ref', 'aws-default'];
  const set = (...more: string[]) => JSON.parse(execFileSync(process.execPath, [cli, ...args, ...more], { encoding: 'utf8' })) as { recorded: EnvironmentRecord; note?: string };
  assert.match(set().note!, /no addresses may reach/);
  assert.match(set('--allow-from', '203.0.113.7', '--protect-data').note!, /answers HTTPS only, and that needs a domain name/);
  assert.equal(set('--domain', site.domain, '--hosted-zone', site.hostedZone).note, undefined);
  const again = set().recorded;
  assert.deepEqual([again.allowedFrom, again.protectData, again.domain, again.hostedZone], [['203.0.113.7/32'], true, site.domain, site.hostedZone]);
  await writeInfra(dir, { product: 'notes', environment: 'test', cloud: 'aws', stack: 'database-website', resources: [], appliedAt: 'x', status: 'ready' });
  const refused = spawnSync(process.execPath, [cli, ...args, '--no-protect-data'], { encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /exists with data protection, so it keeps it/);
});

test('without a recorded environment Thanos creates and deploys nothing; with one, no command asks for an approval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thanos-profile-'));
  const cli = fileURLToPath(new URL('../cli.ts', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args, '--state-dir', dir, '--product', 'notes'], { encoding: 'utf8', input: '' });
  for (const args of [['plan'], ['apply', '--allow-real-cloud'], ['deploy', '--sha', 'a'.repeat(40), '--allow-real-cloud'], ['cicd', '--create', '--allow-real-cloud']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /no environment is recorded for product notes/, args.join(' '));
  }
  assert.deepEqual(readdirSync(dir), [], 'nothing was written');
  assert.equal(run('env', 'set', '--cloud', 'local', '--environment', 'prod').status, 0);
  const plan = run('plan');
  assert.equal(plan.status, 0, plan.stderr);
  assert.doesNotMatch(plan.stdout + plan.stderr, /approv|confirm/i);
});
