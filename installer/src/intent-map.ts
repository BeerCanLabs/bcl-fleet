// Resolves the intent map skill for install, upgrade and status, and builds its factory package.
// docs/it/install-path.md, "Intent Map as a core skill, and how it updates automatically".

import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  cacheRoot, describeIntentMap, intentMapJson, resolveIntentMap, short, type IntentMapResolution,
} from '../../fleet/intent-map-source.ts';
import { REPO_ROOT } from './definition.ts';

export interface PreparedIntentMap {
  resolution: IntentMapResolution;
  line: string;
  packageLine: string;
  packageFile?: string;
  json: Record<string, unknown>;
}

export async function prepareIntentMap(env: NodeJS.ProcessEnv = process.env): Promise<PreparedIntentMap> {
  const resolution = await resolveIntentMap({ env });
  const line = describeIntentMap(resolution);
  let packageFile: string | undefined;
  let packageLine = '';
  try {
    const packer = await import(pathToFileURL(join(REPO_ROOT, 'scripts', 'pack-intent-map.mjs')).href) as {
      pack(outDir: string, root?: string, skillDir?: string, commit?: string, version?: string): string;
    };
    const outDir = join(cacheRoot(env), 'packages', resolution.copy.commit);
    rmSync(outDir, { recursive: true, force: true });
    mkdirSync(join(cacheRoot(env), 'packages'), { recursive: true });
    packageFile = packer.pack(outDir, REPO_ROOT, resolution.copy.dir, resolution.copy.commit, resolution.copy.version);
    packageLine = `\nIntent Map factory package: ${packageFile} (built from ${short(resolution.copy.commit)})`;
  } catch (e) {
    packageLine = `\nIntent Map factory package: not built (${e instanceof Error ? e.message : String(e)})`;
  }
  const json = { ...intentMapJson(resolution), ...(packageFile && existsSync(packageFile) ? { package: packageFile } : {}) };
  return { resolution, line, packageLine, packageFile, json };
}
