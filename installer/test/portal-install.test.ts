// Map d11, "Install puts the Portal at /fleet": the install runs the Product Portal on the factory as the add-on
// service `fleet` (PUT /api/v1/addons/fleet), waits for it to run, and prints <factory>/fleet. On main the install
// made no add-on write at all, so every test here that expects a PUT or a Portal line fails there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { runFleet } from '../src/command.ts';
import { installFleet } from '../../fleet/install.ts';
import { addonErrors, TEST_PORTAL_IMAGE, type FakeFactory, type FakeFactoryOptions } from './fake-factory.ts';
import { captureIo, tempHome, withFactory } from './helpers.ts';

const NEW_IMAGE = `registry.example/bcl-fleet-portal@sha256:${'b'.repeat(64)}`;

function env() {
  const home = tempHome();
  return { BCL_FLEET_HOME: home, FACTORY_TOKEN: 'test-token', BCL_FACTORY_DEPLOYMENTS_DIR: join(home, 'no-deployments'), BCL_INTENT_MAP_UPDATE: 'off' };
}

async function oneCommand(url: string, e: NodeJS.ProcessEnv, portalImage?: string, wait: { portalTimeoutMs?: number; portalPollMs?: number } = {}) {
  const lines: string[] = [];
  const result = await installFleet({
    factoryUrl: url, token: 'test-token', env: e, ...wait,
    ...(portalImage ? { fleet: { portalImage } } : {}),
    io: { say: (t) => lines.push(t), err: (t) => lines.push(t) },
  });
  return { code: result.code, out: lines.join('\n') };
}

async function cli(args: string[], e: NodeJS.ProcessEnv, extra: { portalTimeoutMs?: number; portalPollMs?: number } = {}) {
  const io = captureIo();
  const code = await runFleet(args, io.io, { env: e, ...extra });
  return { code, out: io.stdout + io.stderr, stdout: io.stdout };
}

const addonPuts = (f: FakeFactory) => f.writes.filter((w) => w.method === 'PUT' && w.path === '/api/v1/addons/fleet');

async function withPortalFactory(opts: FakeFactoryOptions, fn: (f: FakeFactory) => Promise<void>) {
  await withFactory({ realSkillShapes: true, ...opts }, fn);
}

test('d11: a first install puts the Portal at /fleet with the image and the company, and prints where the fleet admin signs in', async () => {
  await withPortalFactory({}, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE);
    assert.notEqual(r.code, 1, r.out);
    assert.equal(addonPuts(f).length, 1);
    const addon = f.addons.get('fleet');
    assert.ok(addon, r.out);
    assert.equal(addon.image, TEST_PORTAL_IMAGE);
    assert.equal(addon.port, 8080);
    assert.equal(addon.healthPath, '/healthz');
    // Only the plain settings the Portal needs; the factory sets ADDON_*, FACTORY_* and PORT itself.
    assert.deepEqual(addon.settings, { PORTAL_FLEET_COMPANY: 'acme' });
    assert.match(r.out, /Portal: installed, running/);
    assert.ok(r.out.includes(`The fleet admin signs in at ${f.url}/fleet`), r.out);
  });
});

test('d11: a rerun with the same image and settings writes nothing', async () => {
  await withPortalFactory({}, async (f) => {
    const e = env();
    const first = await oneCommand(f.url, e, TEST_PORTAL_IMAGE);
    assert.notEqual(first.code, 1, first.out);
    const before = f.writes.length;
    const again = await oneCommand(f.url, e, TEST_PORTAL_IMAGE);
    assert.equal(again.code, first.code, again.out);
    assert.deepEqual(f.writes.slice(before), [], 'a rerun made a factory write');
    assert.equal(f.addons.get('fleet')!.revision, 1);
    assert.match(again.out, /Portal: running, unchanged/);
    assert.ok(again.out.includes(`${f.url}/fleet`));
  });
});

test('d11: an upgrade with --portal-image at a new digest upgrades the Portal; with no image it keeps the one running', async () => {
  await withPortalFactory({}, async (f) => {
    const e = env();
    assert.notEqual((await cli(['install', '--url', f.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE], e)).code, 1);
    const up = await cli(['upgrade', '--url', f.url, '--yes', '--portal-image', NEW_IMAGE], e);
    assert.notEqual(up.code, 1, up.out);
    assert.equal(addonPuts(f).length, 2);
    assert.equal(f.addons.get('fleet')!.image, NEW_IMAGE);
    assert.equal(f.addons.get('fleet')!.revision, 2);
    assert.match(up.out, /Portal: upgraded, running/);
    const keep = await cli(['upgrade', '--url', f.url, '--yes'], e);
    assert.notEqual(keep.code, 1, keep.out);
    assert.equal(addonPuts(f).length, 2, 'an upgrade with no image changed the Portal');
    assert.match(keep.out, /Portal: running, unchanged/);
  });
});

test('the number of proxies in front is given once, set on the Portal, and kept by later upgrades', async () => {
  await withPortalFactory({}, async (f) => {
    const e = env();
    const settings = () => f.addons.get('fleet')!.settings;
    const bad = await cli(['install', '--url', f.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE, '--trusted-proxies', '9'], e);
    assert.equal(bad.code, 2, bad.out);
    assert.match(bad.out, /--trusted-proxies is a whole number from 0 to 8/);
    assert.equal(f.writes.length, 0);
    await cli(['install', '--url', f.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE, '--trusted-proxies', '2'], e);
    assert.deepEqual(settings(), { PORTAL_FLEET_COMPANY: 'acme', PORTAL_TRUSTED_PROXY_COUNT: '2' });
    await cli(['upgrade', '--url', f.url, '--yes', '--portal-image', NEW_IMAGE], e);
    assert.deepEqual(settings(), { PORTAL_FLEET_COMPANY: 'acme', PORTAL_TRUSTED_PROXY_COUNT: '2' });
    await cli(['upgrade', '--url', f.url, '--yes', '--trusted-proxies', '0'], e);
    assert.deepEqual(settings(), { PORTAL_FLEET_COMPANY: 'acme', PORTAL_TRUSTED_PROXY_COUNT: '0' });
  });
});

test('d11: with no Portal image, the install reports the build step as an open step and does not fail', async () => {
  await withPortalFactory({}, async (f) => {
    const r = await oneCommand(f.url, env());
    assert.equal(r.code, 4, r.out);
    assert.equal(addonPuts(f).length, 0);
    assert.match(r.out, /build the Portal image \(docker build -f portal\/Dockerfile \.\), push it to a registry the factory pulls from, and rerun with --portal-image/);
    assert.match(r.out, /Open setup steps/);
  });
});

test('d11: a Portal image that is not pinned by digest is refused before anything is written', async () => {
  await withPortalFactory({}, async (f) => {
    const r = await cli(['install', '--url', f.url, '--yes', '--portal-image', 'registry.example/bcl-fleet-portal:latest'], env());
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /pinned by digest/);
    assert.equal(f.writes.length, 0);
  });
});

test('d11: a factory with no add-on host (501) is an open step, not a failure', async () => {
  await withPortalFactory({ addonHost: false }, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE);
    assert.equal(r.code, 4, r.out);
    assert.equal(addonPuts(f).length, 1);
    assert.match(r.out, /this factory has no add-on host/);
  });
});

for (const status of [401, 403, 400, 500, 502]) {
  test(`d11: a Portal install the factory answers with HTTP ${status} fails the install and prints the factory's reasons`, async () => {
    await withPortalFactory({
      answer: (method, path) => method === 'PUT' && path === '/api/v1/addons/fleet'
        ? { status, body: status === 400 ? { error: 'invalid_addon', errors: [{ field: 'settings.X', message: 'a setting may not hold a secret' }] } : { error: `e${status}`, message: `refused with ${status}` } }
        : undefined,
    }, async (f) => {
      const r = await cli(['install', '--url', f.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE], env());
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, new RegExp(`Portal: failed: the factory refused the Portal add-on \\(HTTP ${status}`));
      assert.match(r.out, status === 400 ? /settings\.X: a setting may not hold a secret/ : new RegExp(`refused with ${status}`));
      assert.ok(f.agents.has('acme-flow'), 'the fleet agents are still installed');
    });
  });
}

test('d11: a Portal that is still starting at the timeout is an open step with the health text', async () => {
  await withPortalFactory({ addonState: 'starting', addonHealth: 'not answering yet' }, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE, { portalTimeoutMs: 60, portalPollMs: 10 });
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /the Portal add-on is not running yet \(state starting, health: not answering yet\)/);
    assert.ok(f.requests.filter((q) => q.method === 'GET' && q.path === '/api/v1/addons/fleet').length >= 2, 'the install did not poll');
  });
});

test('d11: the install polls until the Portal runs; a Portal that fails is an open step with its health', async () => {
  await withPortalFactory({ addonStartingReads: 2 }, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE, { portalTimeoutMs: 5000, portalPollMs: 5 });
    assert.match(r.out, /Portal: installed, running/, r.out);
  });
  // Failed until the deadline: the wait does not stop at the first failed read, and reports the last health text.
  await withPortalFactory({ addonState: 'failed', addonHealth: 'HTTP 503' }, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE, { portalTimeoutMs: 80, portalPollMs: 10 });
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /the Portal add-on failed on the factory \(health: HTTP 503\)/);
    assert.ok(f.requests.filter((q) => q.method === 'GET' && q.path === '/api/v1/addons/fleet').length >= 3, 'the install stopped at the first failed read');
  });
});

test('d11: fleet status reports the Portal: installed, its state and its URL', async () => {
  await withPortalFactory({}, async (f) => {
    const e = env();
    await cli(['install', '--url', f.url, '--yes', '--portal-image', TEST_PORTAL_IMAGE], e);
    const st = await cli(['status', '--url', f.url], e);
    assert.ok(st.out.includes(`Portal: installed, state running (health: ok), at ${f.url}/fleet`), st.out);
    const js = await cli(['status', '--url', f.url, '--json'], e);
    const payload = JSON.parse(js.stdout) as { portal: { installed: boolean; state: string; url: string } };
    assert.deepEqual([payload.portal.installed, payload.portal.state, payload.portal.url], [true, 'running', `${f.url}/fleet`]);
  });
  await withPortalFactory({}, async (f) => {
    const e = env();
    await cli(['install', '--url', f.url, '--yes'], e);
    const st = await cli(['status', '--url', f.url], e);
    assert.match(st.out, /Portal: not installed at .*\/fleet/);
  });
});

test('review of #185: a Portal the factory reports failed while it boots is waited for, and the install succeeds once it runs', async () => {
  await withPortalFactory({ addonFailedReads: 3, addonHealth: 'HTTP 503' }, async (f) => {
    const r = await oneCommand(f.url, env(), TEST_PORTAL_IMAGE, { portalTimeoutMs: 5000, portalPollMs: 5 });
    assert.notEqual(r.code, 1, r.out);
    assert.match(r.out, /Portal: installed, running/);
    assert.doesNotMatch(r.out, /Portal: open step/);
    assert.equal(f.addons.get('fleet')!.state, 'running');
  });
});

test('review of #185: a rerun on a failed Portal record sends the PUT again, so the factory starts it, and reaches running', async () => {
  await withPortalFactory({ addonState: 'failed', addonHealth: 'not started: pull failed' }, async (f) => {
    const e = env();
    const first = await oneCommand(f.url, e, TEST_PORTAL_IMAGE, { portalTimeoutMs: 30, portalPollMs: 10 });
    assert.match(first.out, /the Portal add-on failed on the factory \(health: not started: pull failed\)/);
    f.opts.addonState = 'running';
    const again = await oneCommand(f.url, e, TEST_PORTAL_IMAGE, { portalTimeoutMs: 5000, portalPollMs: 5 });
    assert.equal(addonPuts(f).length, 2, again.out);
    assert.match(again.out, /Portal: restarted, running/);
    assert.equal(f.addons.get('fleet')!.state, 'running');
  });
});

test('review of #185: a record with another port or health path is sent again; the PUT keeps the egress routes it had', async () => {
  for (const change of [(a: { port: number }) => { a.port = 9090; }, (a: { healthPath: string }) => { a.healthPath = '/ready'; }]) {
    await withPortalFactory({}, async (f) => {
      const e = env();
      await oneCommand(f.url, e, TEST_PORTAL_IMAGE);
      const a = f.addons.get('fleet')!;
      change(a as never);
      a.egress = { routes: ['github'] };
      const again = await oneCommand(f.url, e, TEST_PORTAL_IMAGE);
      assert.equal(addonPuts(f).length, 2, again.out);
      const body = f.addonPutBodies.at(-1)!;
      assert.equal(body.port, 8080);
      assert.equal(body.healthPath, '/healthz');
      assert.deepEqual(body.egress, { routes: ['github'] });
      assert.deepEqual(f.addons.get('fleet')!.egress, { routes: ['github'] });
    });
  }
});

test('review of #185: the fake factory refuses add-on definitions the real factory refuses', () => {
  const ok = { image: TEST_PORTAL_IMAGE, port: 8080, healthPath: '/healthz', settings: { PORTAL_FLEET_COMPANY: 'acme' } };
  assert.deepEqual(addonErrors('fleet', ok), []);
  const fields = (name: string, body: Record<string, unknown>) => addonErrors(name, body).map((x) => x.field);
  assert.deepEqual(fields('fleet', { ...ok, image: 'registry.example/portal:latest' }), ['image']);
  assert.deepEqual(fields('fleet', { ...ok, port: 0 }), ['port']);
  assert.deepEqual(fields('fleet', { ...ok, port: 70000 }), ['port']);
  assert.deepEqual(fields('fleet', { ...ok, healthPath: 'healthz' }), ['healthPath']);
  assert.deepEqual(fields('fleet', { ...ok, settings: { 'BAD-NAME': 'x' } }), ['settings.BAD-NAME']);
  for (const k of ['ADDON_NAME', 'ADDON_BASE_PATH', 'ADDON_DATA_DIR', 'FACTORY_URL', 'FACTORY_PUBLIC_URL', 'PORT', 'https_proxy', 'NO_PROXY', 'ALL_PROXY']) {
    assert.deepEqual(fields('fleet', { ...ok, settings: { [k]: 'x' } }), [`settings.${k}`], k);
  }
  assert.deepEqual(fields('fleet', { ...ok, settings: { DATABASE_URL: 'postgres://u:p@db.example/x' } }), ['settings.DATABASE_URL']);
  assert.deepEqual(fields('fleet', { ...ok, settings: { NOTE: 'ghp_abc' } }), ['settings.NOTE']);
  assert.deepEqual(fields('fleet', { ...ok, settings: { GITHUB_TOKEN: 'x' } }), ['settings.GITHUB_TOKEN']);
  assert.deepEqual(fields('fleet', { ...ok, egress: { routes: ['GitHub'] } }), ['egress']);
  assert.deepEqual(fields('fleet', { ...ok, egress: { routes: ['github'] } }), []);
  assert.deepEqual(fields('ui', ok), ['name']);
  assert.deepEqual(fields('api', ok), ['name']);
  assert.deepEqual(fields('x', ok), ['name']);
});
