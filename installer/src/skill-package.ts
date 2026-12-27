// The fleet's skills as factory skill packages (agent-factory docs/SKILLS.md, spec: 1), so the install can register
// them in the factory's skill catalog before it adopts them (docs/it/install-path.md, "Each skill is registered first").
//
// A fleet skill folder (skills/<id>) is itself a package: skill.yaml is the factory manifest, fleet-skill.yaml is the
// fleet's own description of the skill (skills/SKILL_SPEC.md), <entry>.py serves it to the agent, and tests/ holds its
// tests. The intent map skill is the exception: skills/intent-map is the intent-map repository, unchanged, and its
// package is built by scripts/pack-intent-map.mjs (installer/src/intent-map.ts).

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { REPO_ROOT } from './definition.ts';

/** The top-level keys a factory skill package manifest may hold (agent-factory packages/contract/src/skill.ts). */
const MANIFEST_KEYS = new Set(['spec', 'id', 'version', 'name', 'description', 'language', 'entry', 'dataClass', 'dataCategory', 'requires', 'actions', 'smoke']);
const REQUIRED_KEYS = ['id', 'version', 'name', 'description', 'language', 'entry', 'smoke'];
const SKIP = new Set(['.git', '__pycache__', '.DS_Store', 'node_modules']);

export function skillDir(id: string, root = REPO_ROOT): string {
  return join(root, 'skills', id);
}

/** Top-level `key: value` pairs of a manifest. Enough for the checks here; the factory parses the full YAML. */
function topLevel(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*):(.*)$/.exec(line);
    if (m) out.set(m[1]!, m[2]!.replace(/\s+#.*$/, '').trim().replace(/^['"]|['"]$/g, ''));
  }
  return out;
}

export function readManifest(dir: string): { id?: string; version?: string } {
  const file = join(dir, 'skill.yaml');
  if (!existsSync(file)) return {};
  const keys = topLevel(readFileSync(file, 'utf8'));
  return { id: keys.get('id'), version: keys.get('version') };
}

function files(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const ent of readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(ent.name) || ent.name.endsWith('.pyc') || ent.isSymbolicLink()) continue;
      const full = join(d, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(relative(dir, full).split('\\').join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * The reasons the factory's package check (agent-factory packages/contract/src/package.ts) would refuse this folder,
 * for the rules a folder can break: the manifest at the root, spec: 1, only manifest keys, the required fields, no
 * visibility or owner, a smoke check, an entry that is in the package, and tests outside vendor/. Empty: it packs.
 */
export function skillPackageIssues(dir: string): string[] {
  const issues: string[] = [];
  const file = join(dir, 'skill.yaml');
  if (!existsSync(file)) return ['package must contain a skill.yaml at root (A1, A19)'];
  const keys = topLevel(readFileSync(file, 'utf8'));
  if (keys.get('spec') !== '1') issues.push('skill package skill.yaml must declare spec: 1 (A22)');
  for (const k of keys.keys()) {
    if (k === 'visibility' || k === 'owner') issues.push(`skill packages drop ${k} field from skill.yaml (A22, H7)`);
    else if (!MANIFEST_KEYS.has(k)) issues.push(`manifest.(root): Unrecognized key '${k}'`);
  }
  for (const k of REQUIRED_KEYS) if (!keys.has(k)) issues.push(`manifest.${k}: Required`);
  const id = keys.get('id') ?? '';
  if (id && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) issues.push('manifest.id: skill id must be kebab-case');
  const version = keys.get('version') ?? '';
  if (version && !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) issues.push('manifest.version: version must be a semantic version');
  const all = files(dir);
  const entry = keys.get('entry') ?? '';
  if (entry && !all.some((f) => f === entry || f === `${entry.replace(/\./g, '/')}.py` || f === `${entry.replace(/\./g, '/')}/__init__.py`)) {
    issues.push(`build: entry ${entry} is not a file or module in the skill folder`);
  }
  const hasTests = all.some((f) => !f.startsWith('vendor/') && (f.startsWith('tests/') || f.includes('/tests/') || (f.split('/').pop() ?? '').startsWith('test_') || f.endsWith('_test.py')));
  if (!hasTests) issues.push('package must contain tests outside vendor/ (A1, A2)');
  return issues;
}

function tarHeader(name: string, size: number, type: '0' | '5', mode: number): Buffer {
  const h = Buffer.alloc(512, 0);
  let prefix = '';
  let file = name;
  if (Buffer.byteLength(name) > 100) {
    const i = name.lastIndexOf('/', name.length - 2);
    if (i < 0 || Buffer.byteLength(name.slice(0, i)) > 155 || Buffer.byteLength(name.slice(i + 1)) > 100) throw new Error(`path too long for a skill package: ${name}`);
    prefix = name.slice(0, i);
    file = name.slice(i + 1);
  }
  h.write(file, 0, 100, 'utf8');
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'latin1');
  h.write('0000000\0', 108, 8, 'latin1');
  h.write('0000000\0', 116, 8, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
  h.write('00000000000\0', 136, 12, 'latin1');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'latin1');
  h.write('ustar\0', 257, 6, 'latin1');
  h.write('00', 263, 2, 'latin1');
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return h;
}

/** Packs a skill folder as a factory skill package: a POSIX ustar archive, gzipped, the same bytes every time. */
export function packSkillDir(dir: string): Buffer {
  const issues = skillPackageIssues(dir);
  if (issues.length) throw new Error(`${dir} is not a factory skill package: ${issues.join('; ')}`);
  const blocks: Buffer[] = [];
  const dirs = new Set<string>();
  for (const rel of files(dir)) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = `${parts.slice(0, i).join('/')}/`;
      if (!dirs.has(d)) { dirs.add(d); blocks.push(tarHeader(d, 0, '5', 0o755)); }
    }
    const content = readFileSync(join(dir, rel));
    blocks.push(tarHeader(rel, content.length, '0', 0o644), content);
    if (content.length % 512) blocks.push(Buffer.alloc(512 - (content.length % 512), 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

/**
 * The package for one skill version the fleet definition names, or undefined when the fleet has none for it.
 * `extra` gives packages built elsewhere (the intent map skill), by `id@version`.
 */
export function fleetSkillPackage(skill: { id: string; version: string }, extra: Record<string, string> = {}, root = REPO_ROOT): Buffer | undefined {
  const built = extra[`${skill.id}@${skill.version}`];
  if (built) return existsSync(built) ? readFileSync(built) : undefined;
  const dir = skillDir(skill.id, root);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return undefined;
  const m = readManifest(dir);
  if (m.id !== skill.id || m.version !== skill.version || skillPackageIssues(dir).length) return undefined;
  return packSkillDir(dir);
}

/**
 * A hash of what a package holds (file names and bytes), the same for the same content whenever and however it was
 * packed. The intent map package names the commit it was built from, which is left out.
 */
export function packageContentHash(pkg: Buffer): string {
  const tar = gunzipSync(pkg);
  const entries: Array<[string, Buffer]> = [];
  for (let off = 0; off + 512 <= tar.length;) {
    const h = tar.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a: number, n: number) => h.subarray(a, a + n).toString('utf8').replace(/\0.*$/s, '');
    const name = `${str(345, 155) ? `${str(345, 155)}/` : ''}${str(0, 100)}`.replace(/^\.\//, '');
    const size = parseInt(str(124, 12).trim() || '0', 8);
    if (str(156, 1) === '0' || str(156, 1) === '') {
      let content = tar.subarray(off + 512, off + 512 + size);
      if (name === 'skill.yaml') content = Buffer.from(content.toString('utf8').replace(/(BeerCanLabs\/intent-map at )[0-9a-f]{7,40}/g, '$1'));
      entries.push([name, content]);
    }
    off += 512 + Math.ceil(size / 512) * 512;
  }
  const hash = createHash('sha256');
  for (const [name, content] of entries.sort((a, b) => (a[0] < b[0] ? -1 : 1))) hash.update(`${name}\0${content.length}\0`).update(content);
  return `sha256:${hash.digest('hex')}`;
}
