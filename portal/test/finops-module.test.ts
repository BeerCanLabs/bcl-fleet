import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createPortal, unconfiguredInspector } from '../src/server.ts';
import { InMemoryConfigStore } from '../src/config/store.ts';
import { InMemoryProductRegistry } from '../src/registry/product.ts';
import { resetModuleCache } from '../../harness/modules.ts';
import { startFleet } from '../../harness/fleet.ts';
import { CORE_AGENTS, fleetAgents } from '../../harness/registration.ts';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKIP = new Set(['node_modules', 'test', 'tests', 'fixtures', 'dist', '__pycache__']);

const FINOPS_MARKERS = [
  'modules/cost/finops',
  'modules/cost/names',
  'modules/cost/registration',
  'modules/cost/skills/finops',
  'modules/cost/config',
];

function coreFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (SKIP.has(name) || name.startsWith('.') || (dir === root && name === 'modules')) continue;
      coreFiles(root, p, out);
    } else if (/\.(ts|mjs|js|cjs|yaml|yml)$/.test(name)) out.push(p);
  }
  return out;
}

const SPECIFIERS = [
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]*)\1/g,
  /\bimport\s*(['"])([^'"]*)\1/g,
  /\bimport\s*\(\s*(['"`])([^'"`]*)/g,
];

function findFinopsImports(file: string, src: string): string[] {
  const found: string[] = [];
  for (const re of SPECIFIERS) {
    const g = new RegExp(re.source, re.flags);
    let m: RegExpExecArray | null;
    while ((m = g.exec(src))) {
      const spec = m[1] === '`' ? m[2]!.split('${')[0]! : m[2]!;
      const resolved = (spec.startsWith('./') || spec.startsWith('../'))
        ? relative(ROOT, resolve(dirname(file), spec)).split(sep).join('/')
        : spec;
      if (FINOPS_MARKERS.some((marker) => resolved.includes(marker) || spec.includes(marker))) {
        found.push(`${spec} (line ${src.slice(0, m.index).split('\n').length})`);
      }
    }
  }
  return found;
}

const twoEpicPlan = {
  id: 'widget-shop-v1',
  epics: [
    { id: 'E1', story_count: 1, deploy_point: false },
    { id: 'E2', story_count: 1, deploy_point: false },
  ],
};

/** Models and prices supplied by the caller. The engine has no hard-coded default tables. */
const ROLE_MODELS = {
  chiefArchitect: 'claude-sonnet-5-5',
  finops: 'claude-haiku-5-5',
  conductor: 'claude-haiku-5-5',
  coder: 'claude-sonnet-5-5',
  reviewer: 'claude-sonnet-5-5',
  'juror-1': 'claude-sonnet-5-5',
  'juror-2': 'gemini-4-argon',
  'juror-3': 'grok-4.7',
  qa: 'claude-sonnet-5-5',
  opsLeader: 'claude-sonnet-5-5',
};
const MODEL_RATES = {
  'claude-sonnet-5-5': { inputPerMTok: 2.00, outputPerMTok: 10.00 },
  'gemini-4-argon': { inputPerMTok: 2.00, outputPerMTok: 10.00 },
  'grok-4.7': { inputPerMTok: 2.00, outputPerMTok: 6.00 },
  'claude-haiku-5-5': { inputPerMTok: 0.10, outputPerMTok: 0.50 },
};

// GET /api/fleet needs a signed-in session.
async function signedInFleet(base: string): Promise<Response> {
  const login = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ principal: 'pat.po', returnTo: '/ui/setup' }), redirect: 'manual',
  });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  return fetch(base + '/api/fleet', { headers: { cookie } });
}

async function withPortal(fleet: Awaited<ReturnType<typeof startFleet>>, fn: (base: string) => Promise<void>) {
  const server = createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new InMemoryConfigStore(),
    apps: [{ identity: 'flow', appSlug: 'acme-flow' }, { identity: 'cody', appSlug: 'acme-cody' }, { identity: 'rev', appSlug: 'acme-rev' }],
    inspector: unconfiguredInspector,
    actor: () => 'tester',
    fleet,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try { await fn(base); } finally { server.close(); }
}

test('core files do not import the FinOps engine, skill, registration or name setting', () => {
  const files = coreFiles(ROOT);
  assert.ok(files.includes(join(ROOT, 'harness', 'modules.ts')));
  assert.ok(files.includes(join(ROOT, 'harness', 'registration.ts')));
  assert.ok(files.some((f) => f.startsWith(join(ROOT, 'portal'))));
  assert.ok(files.some((f) => f.startsWith(join(ROOT, 'skills'))));
  const hits = files.flatMap((f) => findFinopsImports(f, readFileSync(f, 'utf8')).map((w) => `${relative(ROOT, f)}: ${w}`));
  assert.deepEqual(hits, []);
  assert.equal(files.some((f) => f.includes(`${sep}finops`)), false);
});

test('the FinOps engine, skill, registration and name setting live in the cost module', () => {
  const engine = readFileSync(join(ROOT, 'modules/cost/finops.ts'), 'utf8');
  const names = readFileSync(join(ROOT, 'modules/cost/names.ts'), 'utf8');
  const registration = readFileSync(join(ROOT, 'modules/cost/registration.ts'), 'utf8');
  const skill = readFileSync(join(ROOT, 'modules/cost/skills/finops/skill.yaml'), 'utf8');
  assert.match(engine, /export function estimatePlanCost/);
  assert.match(names, /export function finopsName/);
  assert.match(registration, /export function registration/);
  assert.match(skill, /^id: finops$/m);
  assert.equal(CORE_AGENTS.some((a) => a.role === 'finops'), false);
});

test('given the cost module listed, FinOps engine, skill, registration and name come from the module', async () => {
  resetModuleCache();
  const fleet = await startFleet({
    modules: ['cost'],
    module_config: { cost: { finops: { name: 'Ledger' } } },
  });
  const cost = fleet.modules.get('cost');
  assert.equal(typeof cost?.estimatePlanCost, 'function');
  assert.equal(typeof cost?.finopsName, 'function');
  assert.equal(typeof cost?.registration, 'function');
  assert.equal(typeof cost?.estimateSkill, 'function');
  assert.equal((cost!.finopsName as (c: unknown) => string)({ finops: { name: 'Ledger' } }), 'Ledger');

  const estimated = (cost!.estimatePlanCost as (plan: unknown, opts?: unknown) => {
    finops: { agent: string; breakdown: { stories: number; total_expected_usd: number; total_p90_usd: number } };
    markdown: string;
  })(twoEpicPlan, {
    moduleConfig: { finops: { name: 'Ledger' } },
    roleModels: ROLE_MODELS,
    modelRates: MODEL_RATES,
  });
  assert.equal(estimated.finops.agent, 'Ledger');
  assert.equal(estimated.finops.breakdown.stories, 2);
  // Archie 3.50, Cody 4.60, Rev 2.20, Tessa 1.75, the jurors' 24 runs 5.08, Flo and FinOps 0.01, infrastructure 0.28.
  assert.equal(estimated.finops.breakdown.total_expected_usd, 17.42);
  assert.equal(estimated.finops.breakdown.total_p90_usd, 23.42);
  assert.match(estimated.markdown, /FinOps Reviewer:\*\* Ledger/);

  const skillOut = (cost!.estimateSkill as (input: unknown) => { finops: { agent: string } })({
    plan: twoEpicPlan,
    moduleConfig: { finops: { name: 'Ledger' } },
    options: { roleModels: ROLE_MODELS, modelRates: MODEL_RATES },
  });
  assert.equal(skillOut.finops.agent, 'Ledger');

  const agents = fleetAgents(fleet);
  const finops = agents.find((a) => a.role === 'finops');
  assert.ok(finops);
  assert.equal(finops!.name, 'Ledger');
  assert.equal((finops as { skillPath?: string }).skillPath, 'modules/cost/skills/finops');

  await withPortal(fleet, async (base) => {
    const info = await (await signedInFleet(base)).json() as {
      costEnabled: boolean;
      agents: Array<{ role: string; name: string; skillPath?: string }>;
    };
    assert.equal(info.costEnabled, true);
    const listed = info.agents.find((a) => a.role === 'finops');
    assert.equal(listed?.name, 'Ledger');
    assert.equal(listed?.skillPath, 'modules/cost/skills/finops');
  });
});

test('given the cost module listed with no name setting, the FinOps agent is Finley', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: ['cost'] });
  const finops = fleet.contributedAgents.find((a) => a.role === 'finops');
  assert.equal(finops?.name, 'Finley');
});

test('a listed cost module with an invalid FinOps name is refused', async () => {
  resetModuleCache();
  await assert.rejects(
    startFleet({ modules: ['cost'], module_config: { cost: { finops: { name: '<bad>' } } } }),
    /module "cost" configuration refused/,
  );
});

test('module_config for an unlisted module is not read', async () => {
  resetModuleCache();
  const fleet = await startFleet({
    modules: [],
    module_config: { cost: { finops: { name: '<bad>' } } },
  });
  assert.equal(fleet.costEnabled, false);
  assert.deepEqual(fleet.contributedAgents, []);
});
