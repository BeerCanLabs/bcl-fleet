/** Folder helpers for sdlc-map validate, build, and upgrade. JSON data is never rewritten. */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { renderMapHtml, type PageLinks } from './render.ts';
import { DESIGN_SYSTEM_VERSION } from './version.ts';
import { checkMap, parseMapJson, validateMap, type MapCheck } from './validate.ts';

export interface MapFile {
  abs: string;
  rel: string;
  data: unknown;
  check: MapCheck;
}

export interface FolderCheck {
  ok: boolean;
  files: MapFile[];
  errors: string[];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function walkJson(dir: string, root: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    if (name === 'html' || name === 'node_modules' || name.startsWith('.')) continue;
    const abs = join(dir, name);
    const st = statSync(abs);
    if (st.isDirectory()) walkJson(abs, root, out);
    else if (name.endsWith('.json')) out.push(abs);
  }
}

function looksLikeMap(data: unknown): boolean {
  return isObj(data) && (data.kind === 'epic-map' || data.kind === 'initiative-map');
}

export function htmlRel(jsonRel: string): string {
  return jsonRel.replace(/\.json$/i, '.html');
}

function posixRel(from: string, to: string): string {
  return relative(from, to).split('\\').join('/');
}

/** What drawing the map needs, then every rule a map must meet. */
function fullCheck(data: unknown): MapCheck {
  const drawable = validateMap(data);
  return drawable.ok ? checkMap(data) : drawable;
}

export function collectMaps(target: string): MapFile[] {
  const abs = resolve(target);
  const st = statSync(abs);
  const files: string[] = [];
  if (st.isFile()) files.push(abs);
  else walkJson(abs, abs, files);
  const root = st.isFile() ? dirname(abs) : abs;
  const maps: MapFile[] = [];
  for (const file of files) {
    let data: unknown;
    try {
      data = parseMapJson(readFileSync(file, 'utf8'));
    } catch (e) {
      maps.push({
        abs: file,
        rel: posixRel(root, file) || file,
        data: null,
        check: { ok: false, errors: [(e as Error).message], warnings: [] },
      });
      continue;
    }
    if (!looksLikeMap(data) && st.isDirectory()) continue;
    maps.push({
      abs: file,
      rel: posixRel(root, file) || file,
      data,
      check: fullCheck(data),
    });
  }
  return maps;
}

function resolveEpicMap(map: MapFile, epicMap: string, folderRoot: string): string | undefined {
  const beside = resolve(dirname(map.abs), epicMap);
  if (existsSync(beside)) return beside;
  const fromRoot = resolve(folderRoot, epicMap);
  if (existsSync(fromRoot)) return fromRoot;
  return undefined;
}

export function validateTarget(target: string): FolderCheck {
  const abs = resolve(target);
  const folderRoot = statSync(abs).isDirectory() ? abs : dirname(abs);
  const files = collectMaps(target);
  const errors: string[] = [];
  if (!files.length) errors.push(`no initiative or epic maps found in ${target}`);
  const byAbs = new Map(files.map((f) => [f.abs, f]));
  for (const file of files) {
    for (const err of file.check.errors) errors.push(`${file.rel}: ${err}`);
    if (!file.check.ok || !isObj(file.data) || file.data.kind !== 'initiative-map') continue;
    const epics = Array.isArray(file.data.epics) ? file.data.epics : [];
    for (const raw of epics) {
      if (!isObj(raw) || typeof raw.epic_map !== 'string') continue;
      const found = resolveEpicMap(file, raw.epic_map, folderRoot);
      if (!found) {
        errors.push(`${file.rel}: epic ${String(raw.id)} map ${raw.epic_map} is missing`);
        continue;
      }
      const linked = byAbs.get(found) ?? collectMaps(found)[0];
      if (!linked || linked.check.kind !== 'epic-map' || !linked.check.ok) {
        errors.push(`${file.rel}: epic ${String(raw.id)} map ${raw.epic_map} is not a valid epic map`);
      }
    }
  }
  return { ok: errors.length === 0, files, errors };
}

function parentInitiative(epic: MapFile, maps: MapFile[], folderRoot: string): MapFile | undefined {
  for (const map of maps) {
    if (!isObj(map.data) || map.data.kind !== 'initiative-map' || !Array.isArray(map.data.epics)) continue;
    for (const raw of map.data.epics) {
      if (!isObj(raw) || typeof raw.epic_map !== 'string') continue;
      const found = resolveEpicMap(map, raw.epic_map, folderRoot);
      if (found && found === epic.abs) return map;
    }
  }
  return undefined;
}

function linksFor(map: MapFile, maps: MapFile[], folderRoot: string, outRoot: string): PageLinks {
  const links: PageLinks = {};
  if (isObj(map.data) && map.data.kind === 'initiative-map' && Array.isArray(map.data.epics)) {
    const epicHrefs: Record<string, string> = {};
    const fromHtml = join(outRoot, htmlRel(map.rel));
    for (const raw of map.data.epics) {
      if (!isObj(raw) || typeof raw.id !== 'string' || typeof raw.epic_map !== 'string') continue;
      const found = resolveEpicMap(map, raw.epic_map, folderRoot);
      if (!found) continue;
      const epic = maps.find((m) => m.abs === found);
      if (!epic) continue;
      epicHrefs[raw.id] = posixRel(dirname(fromHtml), join(outRoot, htmlRel(epic.rel)));
    }
    links.epicHrefs = epicHrefs;
  }
  const parent = parentInitiative(map, maps, folderRoot);
  if (parent && isObj(parent.data) && isObj(parent.data.initiative)) {
    const fromHtml = join(outRoot, htmlRel(map.rel));
    links.initiativeHref = posixRel(dirname(fromHtml), join(outRoot, htmlRel(parent.rel)));
    links.initiativeTitle = typeof parent.data.initiative.title === 'string'
      ? parent.data.initiative.title
      : 'Initiative';
  }
  return links;
}

export interface BuildResult {
  pages: string[];
  version: string;
}

export function buildMaps(mapsDir: string, outDir: string, theme?: unknown): BuildResult {
  const check = validateTarget(mapsDir);
  if (!check.ok) {
    const err = new Error(check.errors.join('\n'));
    (err as Error & { errors: string[] }).errors = check.errors;
    throw err;
  }
  const absMaps = resolve(mapsDir);
  const folderRoot = statSync(absMaps).isDirectory() ? absMaps : dirname(absMaps);
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  const pages: string[] = [];
  for (const map of check.files) {
    const html = renderMapHtml(map.data, theme, linksFor(map, check.files, folderRoot, absOut));
    const dest = join(absOut, htmlRel(map.rel));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, html);
    pages.push(dest);
  }
  return { pages, version: DESIGN_SYSTEM_VERSION };
}

export function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function jsonHashes(mapsDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const map of collectMaps(mapsDir)) hashes[map.rel] = hashFile(map.abs);
  return hashes;
}

export function upgradeMaps(mapsDir: string, outDir: string, theme?: unknown): BuildResult & { unchanged: boolean } {
  const before = jsonHashes(mapsDir);
  const built = buildMaps(mapsDir, outDir, theme);
  const after = jsonHashes(mapsDir);
  const unchanged = JSON.stringify(before) === JSON.stringify(after);
  if (!unchanged) throw new Error('upgrade changed map JSON; data files must stay untouched');
  return { ...built, unchanged };
}
