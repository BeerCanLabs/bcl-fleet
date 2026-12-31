
// #266: the fleet's test product step uses one read of Flo's setup permission per request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry, type Product, type FlowRunRecord } from '../src/registry/product.ts';
import { InMemoryAdminSettingsStore } from '../src/admin/store.ts';
import { fillSettings } from '../src/admin/schema.ts';
import { MemorySessionStore } from '../src/session.ts';
import { GuidedFlowRunner } from '../src/setup/guided-flow.ts';
import type { FlowRunAuthorization, StartFlowRunInput } from '../src/setup/flow-run.ts';

for (const method of ['GET', 'POST'] as const) {
  test('' + method + ' fleet test product reuses the permission read made when Flo\'s run ends', async () => {
    const registry = new InMemoryProductRegistry();
    const sessions = new MemorySessionStore();
    const session = sessions.create('user:admin', { accessToken: 'tok-1', clientId: 'c', tokenEndpoint: 'http://factory.test/token', resource: 'http://factory.test/api' });
    const auth = { principal: 'user:admin', sessionId: session.id };
    let reads = 0;
    let fail = false;
    let run: Record<string, unknown> = { runId: 'run-1', state: 'WORKING' };
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/wake') && init?.method === 'POST') return Response.json({ runId: 'run-1', state: 'STARTING' }, { status: 202 });
      if (path === '/api/v1/runs/run-1') return Response.json(run);
      if (path.endsWith('/github-app/installations')) {
        reads += 1;
        if (fail) return Response.json({ error: 'unavailable' }, { status: 503 });
        return Response.json({ configured: true, owners: [{ org: 'acme', app: 'flow-old', currentApp: 'flow-new', installed: true, permissions: { administration: 'write' } }] });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;
    class AsAdmin extends GuidedFlowRunner {
      override async start(input: StartFlowRunInput): Promise<FlowRunRecord> { return super.start({ ...input, authorization: auth }); }
      override async refreshRun(record: FlowRunRecord, _auth: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord> { return super.refreshRun(record, auth, product); }
      override async setupPermission(_auth: FlowRunAuthorization, org: string, refused = false) { return super.setupPermission(auth, org, refused); }
    }
    const runner = new AsAdmin({ factoryUrl: 'http://factory.test', flowAgentId: 'acme-flow', registry, sessions, fetch: fetchImpl, findInstalled: false });
    const settings = new InMemoryAdminSettingsStore();
    const baseSettings = fillSettings({
      company_name: 'Acme',
      cloud: { target: 'aws', region: 'us-east-1', environment: 'dev' },
      new_product: { github_org: 'acme', repo_name_rule: '{scope_id}', repo_visibility: 'private', board_title_rule: '{name}', board_columns: ['Done'], backlog_tool: 'github' },
      draft: { answer: 'already-adopted', drafting_table: 'acme/drafting-table' },
      thanos: { deploys: 'yes' },
    });
    await settings.put(baseSettings as never, 'user:admin');
    const server = createPortal({
      registry, configs: new InMemoryConfigStore(), adminSettings: settings, apps: [], inspector: unconfiguredInspector,
      actor: () => 'tester', isAdmin: () => true, flowRunner: runner, fleetStateDir: await mkdtemp(join(tmpdir(), 'fleet-state-')),
    });
    await new Promise<void>((r) => server.listen(0, r));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    try {
      const login = await fetch(base + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ principal: 'user:admin', returnTo: '/ui/setup' }), redirect: 'manual' });
      const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
      const created = await fetch(base + '/portal-api/fleet-test-product', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
      assert.equal(created.status, 201, await created.text());

      const report = method === 'GET'
        ? { stopped: 'app_cannot_create_repos' }
        : { repo: 'acme/fleet-test-product', repoExisted: false, board: 'acme/projects/7', sdlcCommit: '0123456789abcdef0123456789abcdef01234567' };
      run = { runId: 'run-1', state: 'DONE', result: 'Done.\n\n' + String.fromCharCode(96).repeat(3) + 'json\n' + JSON.stringify({ onboarding: report }) + '\n' + String.fromCharCode(96).repeat(3) + '\n' };
      reads = 0;
      const call = () => fetch(base + '/portal-api/fleet-test-product', method === 'GET' ? { headers: { cookie } } : { method, headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
      const res = await call();
      const body = await res.json() as { flowRun: FlowRunRecord; mayCreateRepos?: boolean; setupPermission?: { kind: string } | null };
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.flowRun.state, method === 'GET' ? 'failed' : 'succeeded', JSON.stringify(body));
      assert.equal(body.mayCreateRepos, true);
      assert.equal(body.setupPermission, null);
      assert.equal(reads, 1);
      if (method === 'GET') {
        fail = true;
        const later = await (await call()).json() as typeof body;
        assert.equal(later.mayCreateRepos, undefined);
        assert.equal(later.flowRun.onboarding?.permission?.kind, 'accept');
      }
    } finally { server.close(); }
});
}
