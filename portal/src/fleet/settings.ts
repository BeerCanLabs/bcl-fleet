// Resolve one repo's settings when an event names that repo.
// Product record + portal config, then that repo's sdlc.yaml if present. Never a fleet-wide blob.

import { parse } from 'yaml';
import type { RepoSettings, RepoSettingsReader } from '../../../access/interface.ts';
import type { ConfigResolver, ResolvedConfig } from '../config/store.ts';
import type { InMemoryProductRegistry } from '../registry/product.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { FleetGitHub } from './github.ts';

export interface ResolvedRepoSettings extends RepoSettings {
  resolved: ResolvedConfig;
  /** Parsed sdlc.yaml from the repo, or null when the file is absent. */
  sdlcYaml: unknown | null;
}

export class RepoSettingsResolver implements RepoSettingsReader {
  private readonly registry: InMemoryProductRegistry;
  private readonly configs: ConfigResolver;
  private readonly github: FleetGitHub | null;

  constructor(registry: InMemoryProductRegistry, configs: ConfigResolver, github: FleetGitHub | null = null) {
    this.registry = registry;
    this.configs = configs;
    this.github = github;
  }

  async settingsForRepo(repo: string): Promise<ResolvedRepoSettings | null> {
    const owner = await this.registry.productForRepo(repo);
    if (!owner) return null;
    const resolved = await this.configs.resolve(owner.productId);
    let sdlcYaml: unknown | null = null;
    if (this.github) {
      const raw = await this.github.getFile(repo, 'sdlc.yaml');
      if (raw !== null) {
        sdlcYaml = parse(raw) as unknown;
        assertNoSecrets(sdlcYaml);
      }
    }
    return {
      repo,
      productId: owner.productId,
      configVersion: resolved.version,
      resolved,
      sdlcYaml,
    };
  }
}
