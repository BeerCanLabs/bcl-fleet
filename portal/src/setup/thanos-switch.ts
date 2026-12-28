// "Let Thanos create and deploy" (docs/thanos-environments.md section 3). The answer is one fleet setting; this writes
// it, with each product's own deploy.enabled, next to the environment records, where Thanos reads it before he creates
// or deploys anything. It is written when either setting or an environment is saved, and when the portal starts.

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdminSettingsStore } from '../admin/store.ts';
import { resolveConfig } from '../config/schema.ts';
import type { ConfigStore } from '../config/store.ts';
import { readCicdJob } from '../../../thanos/src/cicd-job.ts';
import { run, type Exec } from '../../../thanos/src/exec.ts';
import { isSlug, readEnvironment } from '../../../thanos/src/record.ts';
import { pushSwitch, writeSwitch, type ThanosSwitch } from '../../../thanos/src/switch.ts';

/** Saved in the portal, but Thanos does not have it, so he still goes by the earlier answer. */
export class ThanosSwitchNotWrittenError extends Error {
  readonly code = 'thanos_switch_not_written';
  readonly errors: string[];
  constructor(products: string[]) {
    const text = `Your change is saved, but it could not be written where Thanos reads it for: ${products.join(', ')}. He still goes by what was there before. Check that the portal can write its state folder, then save again.`;
    super(text);
    this.errors = [text];
  }
}

/** The products with an environment record, registered in the portal or not. */
export async function recordedProducts(stateDir: string): Promise<string[]> {
  try {
    return (await readdir(join(stateDir, 'environments'))).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((p) => isSlug(p)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

const PUSH_LIMIT_MS = 20_000;

export class ThanosSwitches {
  private last: Promise<unknown> = Promise.resolve();
  private readonly stateDir: string;
  private readonly settings: Pick<AdminSettingsStore, 'get'>;
  private readonly configs: Pick<ConfigStore, 'latest'>;
  private readonly exec: Exec;
  constructor(stateDir: string, settings: Pick<AdminSettingsStore, 'get'>, configs: Pick<ConfigStore, 'latest'>, exec: Exec = run) {
    this.stateDir = stateDir; this.settings = settings; this.configs = configs; this.exec = exec;
  }

  /**
   * Writes the switch for one product, or for every product with an environment. One at a time, each from the settings
   * as they are then, so the last save wins. Throws when one could not be written, after trying the others.
   */
  write(only?: string): Promise<void> {
    const next = this.last.then(() => this.writeNow(only));
    this.last = next.catch(() => {});
    return next;
  }

  /** What the settings say now for a product. Settings that cannot be read count as off. */
  async answerFor(product: string): Promise<ThanosSwitch> {
    try {
      const thanos = ({ yes: 'on', no: 'off' } as const)[(await this.settings.get()).thanos.deploys as 'yes' | 'no'] ?? 'unanswered';
      return { product, thanos, deploy: resolveConfig((await this.configs.latest(product))?.overrides ?? {}).deploy.enabled };
    } catch { return { product, thanos: 'unreadable', deploy: false }; }
  }

  private async writeNow(only?: string): Promise<void> {
    let products: string[];
    try { products = (await recordedProducts(this.stateDir)).filter((p) => !only || p === only); } catch { throw new ThanosSwitchNotWrittenError([only ?? 'every product']); }
    const failed: string[] = [];
    for (const product of products) {
      const s = await this.answerFor(product);
      try { await writeSwitch(this.stateDir, s); } catch { failed.push(product); }
    }
    if (failed.length) throw new ThanosSwitchNotWrittenError(failed);
  }

  /**
   * Copies the switch to each CI/CD job there is, which reads its own copy in the cloud. The portal often has no cloud
   * credential of its own; what it could not copy is returned in plain words, never hidden.
   */
  async copyToJobs(only?: string): Promise<string[]> {
    const products = (await recordedProducts(this.stateDir)).filter((p) => !only || p === only);
    const notes = await Promise.all(products.map(async (product) => {
      const job = await readCicdJob(this.stateDir, product);
      if (!job || job.cloud === 'local') return undefined;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<string>((r) => { timer = setTimeout(() => r('no answer in time'), PUSH_LIMIT_MS); });
      const copied = (async () => {
        const env = await readEnvironment(this.stateDir, product);
        return env ? pushSwitch(this.stateDir, env, this.exec) : 'no environment is recorded';
      })().catch((e: unknown) => (e as Error).message || 'it failed');
      const failed = await Promise.race([copied, late]);
      clearTimeout(timer);
      return failed && `The CI/CD job of ${product} does not have this change yet and goes by the answer it had: the portal could not copy it there. Ask Thanos to run: node thanos/cli.ts switch push --product ${product}. A job created before this setting existed does not read it until it is created again.`;
    }));
    return notes.filter((n): n is string => Boolean(n));
  }
}
