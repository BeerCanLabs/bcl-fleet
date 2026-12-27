// Keeps the intent map skill at the latest BeerCanLabs/intent-map main while the Product Portal runs, without
// anyone running a command (docs/it/install-path.md, "Intent Map as a core skill, and how it updates automatically").
//
// When the portal starts with a factory configured, and every PORTAL_INTENT_MAP_CHECK_MINUTES (default 5) after,
// it looks up the latest main, downloads a newer commit unchanged into the fleet's local state folder, and keeps
// the copy Archie runs use. BCL_INTENT_MAP_UPDATE=off and BCL_INTENT_MAP_SOURCE keep their meaning. With
// BCL_INTENT_MAP_PIN set, the checks look for nothing newer; they check that the pinned copy is still exactly that.

import { resolveIntentMap, short, type IntentMapResolution } from '../../../fleet/intent-map-source.ts';

export interface IntentMapUpdaterOptions {
  env?: NodeJS.ProcessEnv;
  resolve?: () => Promise<IntentMapResolution>;
  log?: (line: string) => void;
  /** Check interval in ms; defaults to PORTAL_INTENT_MAP_CHECK_MINUTES (5). 0 turns the background check off. */
  intervalMs?: number;
}

export function checkIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PORTAL_INTENT_MAP_CHECK_MINUTES?.trim();
  if (raw === undefined || raw === '') return 5 * 60_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 5 * 60_000;
  return Math.round(n * 60_000);
}

export class IntentMapUpdater {
  private current?: IntentMapResolution;
  private timer?: NodeJS.Timeout;
  private inflight?: Promise<IntentMapResolution>;
  private lastProblem?: string;
  private readonly resolve: () => Promise<IntentMapResolution>;
  private readonly log: (line: string) => void;
  readonly intervalMs: number;
  checks = 0;

  constructor(opts: IntentMapUpdaterOptions = {}) {
    const env = opts.env ?? process.env;
    // Every background check looks again (maxAgeMs 0), never reusing an earlier lookup.
    this.resolve = opts.resolve ?? (() => resolveIntentMap({ env, maxAgeMs: 0 }));
    this.log = opts.log ?? ((line) => console.log(line));
    this.intervalMs = opts.intervalMs ?? checkIntervalMs(env);
  }

  /** The copy the latest check found, when a check has finished. */
  latest(): IntentMapResolution | undefined { return this.current; }

  async check(): Promise<IntentMapResolution> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const before = this.current?.copy.commit;
      const r = await this.resolve();
      this.checks += 1;
      this.current = r;
      if (r.problem) {
        if (this.lastProblem !== r.problem) {
          this.log(`Intent Map skill (Archie): the latest intent-map on main could not be checked (${r.problem}); still using ${short(r.copy.commit)}`);
        }
        this.lastProblem = r.problem;
      } else {
        this.lastProblem = undefined;
        if (before && before !== r.copy.commit) {
          this.log(`Intent Map skill (Archie): updated to ${short(r.copy.commit)} (was ${short(before)})`);
        } else if (!before) {
          this.log(`Intent Map skill (Archie): intent-map ${r.copy.version} at ${short(r.copy.commit)} (${r.pinned ? 'pinned' : r.copy.origin})`);
        }
      }
      return r;
    })();
    try { return await this.inflight; } finally { this.inflight = undefined; }
  }

  /** Checks now, then on the interval. The timer does not keep the process alive by itself. */
  start(): void {
    void this.check().catch((e) => this.log(`Intent Map skill (Archie): check failed (${e instanceof Error ? e.message : String(e)})`));
    if (this.intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      void this.check().catch((e) => this.log(`Intent Map skill (Archie): check failed (${e instanceof Error ? e.message : String(e)})`));
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
