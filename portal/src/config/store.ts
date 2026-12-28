// Per-product config store: interface plus in-memory and file implementations, and the runtime resolver
// agents use (portal overrides on top of code defaults; last resolved config if the portal is down).

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ChangeQueue, writeDataFile } from '../data-folder-write.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { type ConfigOverrides, type ProductConfig, resolveConfig, validateConfig } from './schema.ts';
import { parseDataFile } from '../kept-file.ts';

export interface ConfigVersion {
  productId: string;
  version: number;
  overrides: ConfigOverrides;
  updatedBy: string;
  updatedAt: string;
}

export class ConfigInvalidError extends Error {
  readonly code = 'config_invalid';
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`config_invalid: ${errors.join('; ')}`);
    this.errors = errors;
  }
}

export interface ConfigStore {
  /** Latest version, or null when the product has never been configured (defaults apply). */
  latest(productId: string): Promise<ConfigVersion | null>;
  /** Validates (schema + secret scan) and stores a new version. */
  put(productId: string, overrides: ConfigOverrides, updatedBy: string): Promise<ConfigVersion>;
  history(productId: string): Promise<ConfigVersion[]>;
}

function checked(overrides: ConfigOverrides): void {
  assertNoSecrets(overrides);
  const errors = validateConfig(resolveConfig(overrides));
  if (errors.length) throw new ConfigInvalidError(errors);
}

export class InMemoryConfigStore implements ConfigStore {
  private data = new Map<string, ConfigVersion[]>();
  async latest(productId: string) { return this.data.get(productId)?.at(-1) ?? null; }
  async history(productId: string) { return [...(this.data.get(productId) ?? [])]; }
  async put(productId: string, overrides: ConfigOverrides, updatedBy: string) {
    checked(overrides);
    const list = this.data.get(productId) ?? [];
    const v: ConfigVersion = { productId, version: list.length + 1, overrides: structuredClone(overrides), updatedBy, updatedAt: new Date().toISOString() };
    list.push(v);
    this.data.set(productId, list);
    return v;
  }
}

/** One JSON file per product holding its full version history. Suitable for local and single-node use. */
export class FileConfigStore implements ConfigStore {
  private readonly dir: string;
  private readonly changes = new ChangeQueue();
  constructor(dir: string) { this.dir = dir; }
  private file(productId: string) {
    // `__defaults__` holds fleet-wide registration defaults; product ids stay slugs.
    if (productId !== '__defaults__' && !/^[a-z0-9][a-z0-9-]{1,62}$/.test(productId)) throw new Error('invalid product id');
    return join(this.dir, `${productId}.config.json`);
  }
  async history(productId: string): Promise<ConfigVersion[]> {
    try { return parseDataFile(await readFile(this.file(productId), 'utf8'), this.file(productId)) as ConfigVersion[]; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []; throw err; }
  }
  async latest(productId: string) { return (await this.history(productId)).at(-1) ?? null; }
  async put(productId: string, overrides: ConfigOverrides, updatedBy: string) {
    checked(overrides);
    return this.changes.run(() => this.putNow(productId, overrides, updatedBy));
  }
  private async putNow(productId: string, overrides: ConfigOverrides, updatedBy: string): Promise<ConfigVersion> {
    await mkdir(this.dir, { recursive: true });
    const list = await this.history(productId);
    const v: ConfigVersion = { productId, version: list.length + 1, overrides: structuredClone(overrides), updatedBy, updatedAt: new Date().toISOString() };
    list.push(v);
    await writeDataFile(this.file(productId), JSON.stringify(list, null, 2));
    return v;
  }
}

export interface ResolvedConfig {
  productId: string;
  /** Portal version the config came from; 0 = no overrides (pure defaults). */
  version: number;
  source: 'portal' | 'last-resolved';
  config: ProductConfig;
}

/** Where an agent records the last config it resolved, so a portal outage never silently falls back to defaults. */
export interface LastResolvedLog {
  read(productId: string): Promise<ResolvedConfig | null>;
  write(resolved: ResolvedConfig): Promise<void>;
}

export class InMemoryLastResolvedLog implements LastResolvedLog {
  private m = new Map<string, ResolvedConfig>();
  async read(id: string) { return this.m.get(id) ?? null; }
  async write(r: ResolvedConfig) { this.m.set(r.productId, structuredClone(r)); }
}

export class ConfigUnavailableError extends Error {
  readonly code = 'config_unavailable';
  constructor(productId: string) { super(`config_unavailable: portal unreachable and no last resolved config for ${productId}`); }
}

export class ConfigResolver {
  private readonly store: ConfigStore;
  private readonly log: LastResolvedLog;
  constructor(store: ConfigStore, log: LastResolvedLog) { this.store = store; this.log = log; }

  async resolve(productId: string): Promise<ResolvedConfig> {
    let latest: ConfigVersion | null;
    try {
      latest = await this.store.latest(productId);
    } catch {
      const last = await this.log.read(productId);
      if (!last) throw new ConfigUnavailableError(productId);
      return { ...last, source: 'last-resolved' };
    }
    const resolved: ResolvedConfig = {
      productId,
      version: latest?.version ?? 0,
      source: 'portal',
      config: resolveConfig(latest?.overrides ?? {}),
    };
    await this.log.write(resolved);
    return resolved;
  }
}
