// Draws a map with the intent map skill's own renderer, so the portal shows the page the skill makes
// (docs/archie-intent-map.md, section 11). Only the copy of the skill in this repository runs here, never one the
// portal downloaded.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SKILL = fileURLToPath(new URL('../../../skills/intent-map', import.meta.url));
const DRAW = fileURLToPath(new URL('./draw-map.py', import.meta.url));

export interface DrawnMap {
  /** The skill's page, unchanged. */
  html: string;
  /** What the skill's own rules say against the map. Empty for a map the skill accepts. */
  refused: string[];
}

/** The code says why in the portal's log, which leaves out messages (request-log.ts). */
export class MapDrawError extends Error {
  override readonly name = 'MapDrawError';
  readonly code: string;
  constructor(message: string, code = 'map_not_drawn') {
    super(message);
    this.code = code;
  }
}

export interface MapDrawerOptions {
  /** The command and the arguments before the map. */
  command?: [string, ...string[]];
  timeoutMs?: number;
  maxBytes?: number;
  /** How many pages are kept, and how many are drawn at the same time. */
  keep?: number;
  atOnce?: number;
  /** How many draws may wait for their turn, and for how long. */
  maxWaiting?: number;
  waitMs?: number;
  /** How long a map that ran out of time is not tried again. */
  slowMs?: number;
}

/** The most cards, and the most dependencies, a map is drawn with. No map people read comes near them; the skill's routing gets slow beyond them. */
export const MAX_MAP_CARDS = 150;
export const MAX_MAP_EDGES = 300;

function tooLarge(data: unknown): boolean {
  const map = (data ?? {}) as Record<string, unknown>;
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  // An epic-map-v1 keeps its dependencies on its slices.
  const onSlices = list(map.slices).reduce((n: number, s) => n + list((s as { depends_on?: unknown } | null)?.depends_on).length, 0);
  return ['demos', 'epics', 'slices'].some((k) => list(map[k]).length > MAX_MAP_CARDS) || list(map.edges).length + onSlices > MAX_MAP_EDGES;
}

export class MapDrawer {
  private readonly kept = new Map<string, Promise<DrawnMap>>();
  private readonly waiting: Array<() => void> = [];
  /** Maps that ran out of time, and until when they are not tried again. */
  private readonly slow = new Map<string, number>();
  private drawing = 0;
  private readonly o: Required<MapDrawerOptions>;

  constructor(opts: MapDrawerOptions = {}) {
    this.o = { command: ['python3', '-I', '-B', DRAW, SKILL], timeoutMs: 15_000, maxBytes: 20_000_000, keep: 40, atOnce: 3, maxWaiting: 20, waitMs: 10_000, slowMs: 60_000, ...opts };
  }

  /** The same map is drawn once: the page depends on nothing but the map. A failure is not kept. */
  draw(data: unknown): Promise<DrawnMap> {
    if (tooLarge(data)) return Promise.reject(new MapDrawError(`the map has more than ${MAX_MAP_CARDS} cards or ${MAX_MAP_EDGES} dependencies`, 'map_too_large'));
    const json = JSON.stringify(data);
    const key = createHash('sha256').update(json).digest('hex');
    const until = this.slow.get(key);
    if (until !== undefined && until > Date.now()) return Promise.reject(new MapDrawError('the map ran out of time a moment ago', 'map_draw_timeout'));
    this.slow.delete(key);
    const known = this.kept.get(key);
    const page = known ?? this.run(json);
    this.kept.delete(key);
    this.kept.set(key, page);
    if (!known) page.catch((err: unknown) => {
      if (this.kept.get(key) === page) this.kept.delete(key);
      if (!(err instanceof MapDrawError) || err.code !== 'map_draw_timeout') return;
      this.slow.set(key, Date.now() + this.o.slowMs);
      if (this.slow.size > 200) this.slow.delete(this.slow.keys().next().value!);
    });
    while (this.kept.size > this.o.keep) this.kept.delete(this.kept.keys().next().value!);
    return page;
  }

  private async run(json: string): Promise<DrawnMap> {
    if (this.drawing >= this.o.atOnce) await this.turn();
    else this.drawing++;
    try {
      return await this.python(json);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.drawing--;
    }
  }

  private turn(): Promise<void> {
    const busy = () => new MapDrawError('too many maps are being drawn', 'map_draw_busy');
    if (this.waiting.length >= this.o.maxWaiting) return Promise.reject(busy());
    return new Promise((resolve, reject) => {
      const go = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        this.waiting.splice(this.waiting.indexOf(go), 1);
        reject(busy());
      }, this.o.waitMs);
      this.waiting.push(go);
    });
  }

  private python(json: string): Promise<DrawnMap> {
    const [file, ...args] = this.o.command;
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, {
        timeout: this.o.timeoutMs, killSignal: 'SIGKILL', maxBuffer: this.o.maxBytes, encoding: 'utf8',
        // None of the portal's settings, which hold secrets.
        env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
      }, (err, stdout, stderr) => {
        if (err) {
          const [code, why] = err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? ['map_page_too_large', 'the page was too large']
            : err.killed ? ['map_draw_timeout', `it took longer than ${this.o.timeoutMs} ms`]
            : (err.code as unknown) === 'ENOENT' ? ['python3_missing', 'python3 is not installed']
            : ['map_draw_failed', stderr.trim().split('\n').at(-1) || err.message];
          return reject(new MapDrawError(`the intent map skill could not draw the map: ${why.slice(0, 300)}`, code));
        }
        try {
          const out = JSON.parse(stdout) as DrawnMap;
          if (typeof out.html !== 'string' || !Array.isArray(out.refused)) throw new Error('no page');
          resolve(out);
        } catch {
          reject(new MapDrawError('the intent map skill gave no page'));
        }
      });
      // A renderer that stops early closes its input; its exit code says why.
      child.stdin?.on('error', () => {});
      child.stdin?.end(json);
    });
  }
}

export const mapDrawer = new MapDrawer();

/**
 * Every script the skill's pages can hold, for the browser's list of allowed scripts (security-headers.ts). The skill leaves lines out
 * of its one script when a map does not use a feature (render_html in render/html.py), so it has a few forms. They are worked out from
 * the skill's source, never read from a drawn page, so nothing in a map can add one.
 */
export function skillPageScripts(): string[] {
  const source = readFileSync(`${SKILL}/render/html.py`, 'utf8');
  const script = /^_INTERACTIVE_JS = r"""([\s\S]*?)"""$/m.exec(source)?.[1];
  if (!script) throw new Error('skills/intent-map/render/html.py holds no page script');
  const without = (text: string, ...marks: string[]) => text.split(/(?<=\n)/).filter((line) => !marks.some((m) => line.includes(m))).join('');
  const forms = new Set<string>();
  // Since skill v0.13.0 a map with outputs or test cases keeps the v0130-only lines and drops the legacy detail grid;
  // any other map drops the v0130-only lines and keeps the legacy grid line without its marker.
  const outputs = [without(script, 'legacy-detail-grid'), without(script, 'v0130-only').replaceAll(' /*legacy-detail-grid*/', '')];
  // Since skill v0.11.1 a page whose decision chips do not all fit keeps the v0111-only lines; any other page drops them.
  const decisions = outputs.flatMap((o) => [o, without(o, 'v0111-only')]);
  for (const v0130 of decisions) {
  for (const a of [v0130, without(v0130, 'v080-only')]) {
    for (const b of [a, without(a, 'v090-only')]) {
      const noProgress = without(b, 'v060-only');
      forms.add(b.replaceAll('COMPLETION_ACTIVE', 'true'));
      forms.add(noProgress.replaceAll('COMPLETION_ACTIVE', 'true'));
      forms.add(without(noProgress, 'COMPLETION_ACTIVE', 'doneHtml', 'Completion is progress', 'done-only'));
    }
  }
  }
  return [...forms];
}
