import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadModules, moduleNames, MODULES_DIR, resetModuleCache } from '../../harness/modules.ts';
import { startFleet } from '../../harness/fleet.ts';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SKIP = new Set(['node_modules', 'test', 'tests', 'fixtures', 'dist', '__pycache__']);

function coreFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (SKIP.has(name) || name.startsWith('.') || (dir === root && name === 'modules')) continue;
      coreFiles(root, p, out);
    } else if (/\.(ts|mjs|js|cjs)$/.test(name)) out.push(p);
  }
  return out;
}

const SPECIFIERS = [
  /\b(?:import|export)\b[^'"`;]*?\bfrom\s*(['"])([^'"]*)\1/g,
  /\bimport\s*(['"])([^'"]*)\1/g,
  /\bimport\s*\(\s*(['"`])([^'"`]*)/g,
];

function findModuleImports(file: string, src: string, root: string): string[] {
  const modulesDir = join(root, 'modules');
  const intoModules = (p: string) => p === modulesDir || p.startsWith(modulesDir + sep);
  const found: string[] = [];
  for (const re of SPECIFIERS) {
    const g = new RegExp(re.source, re.flags);
    let m: RegExpExecArray | null;
    while ((m = g.exec(src))) {
      const spec = m[1] === '`' ? m[2]!.split('${')[0]! : m[2]!;
      let target: string | null = null;
      if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') target = resolve(dirname(file), spec);
      if (target && intoModules(target)) found.push(`${spec} (line ${src.slice(0, m.index).split('\n').length})`);
    }
  }
  return found;
}

test('no core file imports from a module package', () => {
  const files = coreFiles(ROOT);
  assert.ok(files.includes(join(ROOT, 'harness', 'modules.ts')), 'the scan covers the loader itself');
  assert.ok(files.some((f) => f.startsWith(join(ROOT, 'portal'))), 'the scan covers portal/');
  const hits = files.flatMap((f) => findModuleImports(f, readFileSync(f, 'utf8'), ROOT).map((w) => `${relative(ROOT, f)}: ${w}`));
  assert.deepEqual(hits, []);
});

function fixtureModules(names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'bcl-modules-'));
  const key = `__bclModuleLoads_${relative(tmpdir(), dir).replace(/\W/g, '_')}`;
  (globalThis as Record<string, unknown>)[key] = {};
  for (const name of names) {
    mkdirSync(join(dir, name));
    writeFileSync(
      join(dir, name, 'index.ts'),
      `globalThis[${JSON.stringify(key)}][${JSON.stringify(name)}] = (globalThis[${JSON.stringify(key)}][${JSON.stringify(name)}] ?? 0) + 1;\nexport const name = ${JSON.stringify(name)};\n`,
    );
  }
  return {
    dir,
    loads: () => ({ ...((globalThis as Record<string, unknown>)[key] as Record<string, number>) }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('given no modules listed, when the fleet starts, no module package is loaded', async () => {
  resetModuleCache();
  const fx = fixtureModules(['cost']);
  try {
    for (const config of [{}, { modules: [] }, { modules: undefined }, { modules: null }, undefined]) {
      const calls: string[] = [];
      const out = await loadModules(config, { dir: fx.dir, importer: (href) => { calls.push(href); return import(href) as Promise<Record<string, unknown>>; } });
      assert.equal(out.size, 0);
      assert.deepEqual(calls, []);
    }
    assert.deepEqual(fx.loads(), {});
    assert.equal((await loadModules({})).size, 0);
    assert.equal(MODULES_DIR.href, new URL('../modules/', pathToFileURL(join(ROOT, 'harness', 'modules.ts'))).href);
  } finally {
    fx.cleanup();
  }
});

test('given a listed module, when the fleet starts, it is loaded once and unlisted modules stay unloaded', async () => {
  resetModuleCache();
  const fx = fixtureModules(['cost', 'audit-log', 'unlisted']);
  try {
    const calls: string[] = [];
    const importer = (href: string) => { calls.push(href); return import(href) as Promise<Record<string, unknown>>; };
    const first = await loadModules({ modules: ['cost', 'audit-log'] }, { dir: fx.dir, importer });
    assert.deepEqual([...first.keys()], ['cost', 'audit-log']);
    assert.equal(first.get('cost')?.name, 'cost');
    assert.deepEqual(fx.loads(), { cost: 1, 'audit-log': 1 });
    const again = await loadModules({ modules: ['audit-log', 'cost'] }, { dir: fx.dir, importer });
    assert.equal(again.get('cost'), first.get('cost'));
    assert.equal(calls.length, 2);
    assert.deepEqual(fx.loads(), { cost: 1, 'audit-log': 1 });
  } finally {
    fx.cleanup();
  }
});

test('a bad module list loads nothing', async () => {
  resetModuleCache();
  const fx = fixtureModules(['cost']);
  try {
    const calls: string[] = [];
    const importer = (href: string) => { calls.push(href); return import(href) as Promise<Record<string, unknown>>; };
    for (const modules of ['cost', ['cost', 'cost'], ['Cost'], [''], ['../cost'], ['cost/index'], [{}], ['x'.repeat(41)]]) {
      await assert.rejects(loadModules({ modules }, { dir: fx.dir, importer }), /^Error: invalid modules: /, JSON.stringify(modules));
    }
    assert.deepEqual(calls, []);
    assert.deepEqual(fx.loads(), {});
    assert.throws(() => moduleNames({ modules: ['cost', 'cost'] }), /"cost" is listed twice/);
  } finally {
    fx.cleanup();
  }
});

test('starting the fleet with no module listed does not load the cost package', async () => {
  resetModuleCache();
  const fleet = await startFleet({ modules: [] });
  assert.equal(fleet.modules.size, 0);
  assert.equal(fleet.costEnabled, false);
});
