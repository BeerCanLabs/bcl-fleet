// Module loader. A module is an optional package at modules/<name>/index.ts. Only the deployment's
// configuration lists modules (`modules:`), and this loader is the only way core code reaches one:
// no core file may import a module package. With no module listed, nothing is imported. A listed
// module is imported once per process, however often the fleet starts.

import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MODULE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const MODULE_NAME_MAX = 40;
export const MODULES_DIR = new URL('../modules/', import.meta.url);

export interface FleetConfig {
  modules?: unknown;
  /** Per-module configuration. Read only for modules the deployment lists. */
  module_config?: unknown;
}

export interface ContributedAgent {
  role: string;
  id: string;
  name: string;
  skill?: string;
  skillPath?: string;
  module: string;
}

export type ModuleImporter = (href: string) => Promise<Record<string, unknown>>;

const loaded = new Map<string, Promise<Record<string, unknown>>>();

const defaultImporter: ModuleImporter = (href) => import(href) as Promise<Record<string, unknown>>;

/** The module names a configuration lists, validated. Throws "invalid modules: ..." on a bad list. */
export function moduleNames(config: FleetConfig | null | undefined): string[] {
  const list = config?.modules;
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new Error('invalid modules: must be a list of module names');
  const seen = new Set<string>();
  for (const name of list) {
    if (typeof name !== 'string' || name.length > MODULE_NAME_MAX || !MODULE_NAME.test(name)) {
      throw new Error(`invalid modules: ${JSON.stringify(name)} is not a module name`);
    }
    if (seen.has(name)) throw new Error(`invalid modules: "${name}" is listed twice`);
    seen.add(name);
  }
  return [...seen];
}

function modulesBase(dir: URL | string): URL {
  if (dir instanceof URL) return new URL(dir.href.endsWith('/') ? dir.href : `${dir.href}/`);
  const path = String(dir);
  return pathToFileURL(path.endsWith(sep) ? path : `${path}${sep}`);
}

/**
 * Imports each listed module from <dir>/<name>/index.ts and returns a Map of name -> module namespace,
 * in listed order. With no module listed it imports nothing and returns an empty Map. Every name is
 * checked before any import, so a bad list loads nothing. A module that fails to import throws
 * `module "<name>" failed to load: ...` and is not cached, so a later start can try again.
 */
export async function loadModules(
  config: FleetConfig | null | undefined,
  { dir = MODULES_DIR, importer = defaultImporter }: { dir?: URL | string; importer?: ModuleImporter } = {},
): Promise<Map<string, Record<string, unknown>>> {
  const names = moduleNames(config);
  const out = new Map<string, Record<string, unknown>>();
  const base = modulesBase(dir);
  for (const name of names) {
    const href = new URL(`${name}/index.ts`, base).href;
    if (!loaded.has(href)) {
      loaded.set(href, Promise.resolve().then(() => importer(href)));
    }
    try {
      out.set(name, await loaded.get(href)!);
    } catch (err) {
      loaded.delete(href);
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`module "${name}" failed to load: ${message}`);
    }
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Configuration object for one listed module, or undefined. Unlisted modules are not read. */
export function moduleConfigOf(config: FleetConfig | null | undefined, name: string): unknown {
  const all = config?.module_config;
  if (!isPlainObject(all) || !Object.hasOwn(all, name)) return undefined;
  return all[name];
}

/**
 * Validate each listed module's configuration through that module's `validateModuleConfig` export.
 * Unlisted module_config entries are ignored. A listed module whose config is invalid is refused.
 */
export function validateListedModuleConfig(
  modules: Map<string, Record<string, unknown>>,
  config: FleetConfig | null | undefined,
): void {
  for (const [name, ns] of modules) {
    const validate = ns.validateModuleConfig;
    if (typeof validate !== 'function') continue;
    const errors = (validate as (c: unknown) => unknown)(moduleConfigOf(config, name));
    if (!Array.isArray(errors)) {
      throw new Error(`module "${name}" validateModuleConfig must return a list of errors`);
    }
    if (errors.length) {
      throw new Error(`module "${name}" configuration refused: ${errors.map(String).join('; ')}`);
    }
  }
}

/**
 * Agent entries contributed by listed modules. Core never imports a module package: it reads
 * `registration` from the namespaces loadModules() returned.
 */
export function contributedAgents(
  modules: Map<string, Record<string, unknown>>,
  config: FleetConfig | null | undefined = {},
): ContributedAgent[] {
  const out: ContributedAgent[] = [];
  for (const [name, ns] of modules) {
    const registration = ns.registration;
    if (registration === undefined) continue;
    if (typeof registration !== 'function') {
      throw new Error(`module "${name}" registration must be a function`);
    }
    const entry = (registration as (c: unknown) => unknown)(moduleConfigOf(config, name));
    if (!isPlainObject(entry) || typeof entry.role !== 'string' || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
      throw new Error(`module "${name}" registration must return { role, id, name }`);
    }
    const agent: ContributedAgent = {
      role: entry.role,
      id: entry.id,
      name: entry.name,
      module: name,
    };
    if (typeof entry.skill === 'string') agent.skill = entry.skill;
    if (typeof entry.skillPath === 'string') agent.skillPath = entry.skillPath;
    out.push(agent);
  }
  return out;
}

/** Test helper: drop the process-wide import cache so a later start can load fixtures again. */
export function resetModuleCache(): void {
  loaded.clear();
}
