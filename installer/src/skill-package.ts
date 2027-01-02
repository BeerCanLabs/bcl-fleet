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
import { crc32, gunzipSync, gzipSync } from 'node:zlib';
import { REPO_ROOT } from './definition.ts';
import type { AddonAction } from './types.ts';

/** The top-level keys a factory skill package manifest may hold (agent-factory packages/contract/src/skill.ts). */
const MANIFEST_KEYS = new Set(['spec', 'id', 'version', 'name', 'description', 'language', 'entry', 'dataClass', 'dataCategory', 'requires', 'actions', 'smoke']);
const REQUIRED_KEYS = ['id', 'version', 'name', 'description', 'language', 'entry', 'smoke'];
const SKIP = new Set(['.git', '__pycache__', '.pytest_cache', '.DS_Store', 'node_modules']);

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

export interface SkillAction { id: string; route: string; method: string; path: string; hold: boolean }

const ACTION_KEYS = ['id', 'route', 'method', 'path', 'hold'];
const ACTION_ID = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
/** Plain segments or whole {name} segments; ** at the end is the rest of the path. */
const ACTION_PATH = /^\/$|^(?:\/(?:[A-Za-z0-9._~-]+|\{[A-Za-z][A-Za-z0-9_]*\}))+(?:\/\*\*)?$/;

/** The lines under a top-level key of a manifest, up to the next top-level key. */
function blockOf(text: string, key: string): string[] {
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (at < 0) return [];
  const end = lines.findIndex((l, i) => i > at && /^[A-Za-z_]/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end).filter((l) => l.trim() && !l.trim().startsWith('#'));
}

/** The actions a manifest lists, one `key: value` a line as the fleet writes them. Anything else in the list is an issue. */
export function readActions(manifest: string): { actions: SkillAction[]; issues: string[] } {
  const issues: string[] = [];
  const items: Array<Record<string, string>> = [];
  for (const line of blockOf(manifest, 'actions')) {
    const m = /^ {2}(- |  )([a-z]+): (\S+)$/.exec(line);
    if (!m || (m[1] === '  ' && !items.length)) { issues.push(`manifest.actions: could not read "${line.trim()}"`); continue; }
    if (m[1] === '- ') items.push({});
    items.at(-1)![m[2]!] = m[3]!;
  }
  const routes = blockOf(manifest, 'requires').map((l) => /^ +routes: \[(.*)\]$/.exec(l)?.[1]).find((r) => r !== undefined)?.split(',').map((r) => r.trim().replace(/^"|"$/g, '')) ?? [];
  const ids = new Set<string>();
  items.forEach((a, i) => {
    const bad = (field: string, message: string) => issues.push(`manifest.actions.${i}.${field}: ${message}`);
    for (const k of Object.keys(a)) if (!ACTION_KEYS.includes(k)) bad(k, 'unknown field');
    for (const k of ACTION_KEYS) if (a[k] === undefined) bad(k, 'Required');
    if (a.id && (!ACTION_ID.test(a.id) || ids.has(a.id))) bad('id', 'an id is unique, in kebab-case or snake_case');
    ids.add(a.id ?? '');
    if (a.route && !routes.includes(a.route)) bad('route', `${a.route} is not in requires.routes`);
    if (a.method && !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(a.method)) bad('method', 'not a method');
    if (a.path && !ACTION_PATH.test(a.path)) bad('path', 'a path is plain segments or whole {name} segments, with ** only at the end');
    if (a.hold && a.hold !== 'true' && a.hold !== 'false') bad('hold', 'true or false');
  });
  const smoke = blockOf(manifest, 'smoke').map((l) => /^ +action: (\S+)$/.exec(l)?.[1]).find(Boolean);
  if (items.length && !ids.has(smoke ?? '')) issues.push('manifest.smoke.action: must be one of the actions');
  return { issues, actions: issues.length ? [] : items.map((a) => ({ id: a.id!, route: a.route!, method: a.method!, path: a.path!, hold: a.hold === 'true' })) };
}

/** What a fleet skill calls in the add-on `name`: all of it, or the actions named in `only`. */
export function addonActionsOf(id: string, name: string, only?: string[], root = REPO_ROOT): AddonAction[] {
  const { actions, issues } = readActions(readFileSync(join(skillDir(id, root), 'skill.yaml'), 'utf8'));
  if (issues.length) throw new Error(`skills/${id}/skill.yaml: ${issues.join('; ')}`);
  const unknown = only?.filter((x) => !actions.some((a) => a.id === x)) ?? [];
  if (unknown.length) throw new Error(`skills/${id}/skill.yaml has no action ${unknown.join(', ')}`);
  return actions.filter((a) => a.route === `addon:${name}` && (!only || only.includes(a.id))).map(({ method, path, hold }) => ({ method, path, hold }));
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
  issues.push(...readActions(readFileSync(file, 'utf8')).issues);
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

/**
 * A gzip file that holds `data` as it is. A compressor's output depends on its version, and the factory names a package by
 * the hash of its bytes, so an approval could not be tied to this fleet's own package if the bytes were not always the same.
 */
export function plainGzip(data: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])];
  for (let at = 0; at === 0 || at < data.length; at += 65_535) {
    const block = data.subarray(at, at + 65_535);
    const head = Buffer.alloc(5);
    head[0] = at + 65_535 >= data.length ? 1 : 0;
    head.writeUInt16LE(block.length, 1);
    head.writeUInt16LE(block.length ^ 0xffff, 3);
    parts.push(head, block);
  }
  const end = Buffer.alloc(8);
  end.writeUInt32LE(crc32(data), 0);
  end.writeUInt32LE(data.length % 2 ** 32, 4);
  return Buffer.concat([...parts, end]);
}

/** What the factory calls a package's hash: SHA-256 of its bytes, in hex. */
export const packageSha256 = (pkg: Buffer): string => createHash('sha256').update(pkg).digest('hex');

/** The hash of the same package as this fleet packed it before, with a compressor. */
export const packageSha256Before = (pkg: Buffer): string => packageSha256(gzipSync(gunzipSync(pkg)));

type PackageLock = { packages: Record<string, string>; packagesBefore: Record<string, string> };
let locked: PackageLock | undefined;

/**
 * The hashes a package of the fleet can have on a factory, for `fleet approve` and for the portal alike: what
 * artifacts/content-lock.json holds for it. The portal image does not have all files of a package, so it can't pack one.
 * `pkg`: the package as it is here, for a version the lock does not know, and for a compressor that is not the lock's.
 */
export function packageHashes(skill: { id: string; version: string }, pkg?: Buffer): string[] {
  locked ??= { packages: {}, packagesBefore: {}, ...JSON.parse(readFileSync(join(REPO_ROOT, 'installer', 'artifacts', 'content-lock.json'), 'utf8')) as Partial<PackageLock> };
  const key = `${skill.id}@${skill.version}`;
  return [...new Set([locked.packages[key], locked.packagesBefore[key], ...(pkg ? [packageSha256(pkg), packageSha256Before(pkg)] : [])].filter((h) => h !== undefined))];
}

/** Packs a skill folder as a factory skill package: a POSIX ustar archive, gzipped, the same bytes every time. */
export function packSkillDir(dir: string): Buffer {
  const issues = skillPackageIssues(dir);
  if (issues.length) throw new Error(`${dir} is not a factory skill package: ${issues.join('; ')}`);
  return packFiles(dir);
}

/** The same for a folder that was put together for it. `modes`: a program stays one. */
export function packFiles(dir: string, modes = false): Buffer {
  const blocks: Buffer[] = [];
  const dirs = new Set<string>();
  for (const rel of files(dir)) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = `${parts.slice(0, i).join('/')}/`;
      if (!dirs.has(d)) { dirs.add(d); blocks.push(tarHeader(d, 0, '5', 0o755)); }
    }
    const content = readFileSync(join(dir, rel));
    blocks.push(tarHeader(rel, content.length, '0', modes && statSync(join(dir, rel)).mode & 0o100 ? 0o755 : 0o644), content);
    if (content.length % 512) blocks.push(Buffer.alloc(512 - (content.length % 512), 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return plainGzip(Buffer.concat(blocks));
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
