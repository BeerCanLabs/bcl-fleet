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

/** Test helper: drop the process-wide import cache so a later start can load fixtures again. */
export function resetModuleCache(): void {
  loaded.clear();
}
