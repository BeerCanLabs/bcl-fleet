// What the portal was told about the stories and demos of approved maps, one file for each product in
// <dataDir>/map-progress (docs/map-progress.md). Which stories run or are done stays in stories.json.

import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { KeptFileError, readKeptJson, writeKeptJson } from '../kept-file.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import type { Delegation, DemoChange, DemoCheck, Interaction, ProgressRecords, SignOff, StoryHold, StoryLink } from './progress.ts';

const LISTS = ['links', 'changes', 'waits', 'holds', 'checks', 'signOffs', 'delegations', 'interactions', 'dropped'] as const;
const empty = (): ProgressRecords => ({ links: [], changes: [], waits: [], holds: [], checks: [], signOffs: [], delegations: [], interactions: [], dropped: [] });

export class MapProgressStore {
  private readonly products = new Map<string, ProgressRecords>();
  private readonly dir?: string;
  private readonly now: () => string;

  constructor(opts: { dataDir?: string; now?: () => string } = {}) {
    this.dir = opts.dataDir ? join(opts.dataDir, 'map-progress') : undefined;
    this.now = opts.now ?? (() => new Date().toISOString());
    // A file that cannot be read stops the start, like the portal's other kept files.
    if (this.dir && existsSync(this.dir)) for (const f of readdirSync(this.dir)) if (f.endsWith('.json')) this.get(f.slice(0, -5));
  }

  /** Read only: change it through the methods below. */
  get(productId: string): Readonly<ProgressRecords> {
    const known = this.products.get(productId);
    if (known) return known;
    const records = empty();
    const kept = this.dir ? readKeptJson(join(this.dir, `${productId}.json`)) : undefined;
    if (kept !== undefined) {
      for (const name of LISTS) {
        const list = (kept as Record<string, unknown> | null)?.[name] ?? [];
        if (!Array.isArray(list) || !list.every((x) => x && typeof x === 'object')) throw new KeptFileError(join(this.dir!, `${productId}.json`) + ` does not hold a list of ${name}`);
        (records as unknown as Record<string, unknown[]>)[name] = list;
      }
    }
    this.products.set(productId, records);
    return records;
  }

  /** It counts only once it is saved, so a failed write changes nothing. */
  private change(productId: string, change: Partial<ProgressRecords>): void {
    assertNoSecrets(change);
    const next = { ...this.get(productId), ...change };
    if (this.dir) writeKeptJson(join(this.dir, `${productId}.json`), next);
    this.products.set(productId, next);
  }

  /** Gives stories their places. A demo that gets or loses a story has changed. */
  link(productId: string, places: Array<StoryLink & { ready?: boolean }>): void {
    const { links, dropped } = this.get(productId);
    const back = places.filter((p) => p.ready !== false);
    const isDropped = (story: string) => dropped.some((d) => d.story === story) && !back.some((p) => p.story === story);
    const fresh = places.filter((p) => !isDropped(p.story) && !links.some((l) => l.story === p.story && l.map === p.map && l.demo === p.demo));
    if (!fresh.length) return;
    const moved = links.filter((l) => fresh.some((p) => p.story === l.story));
    this.change(productId, {
      links: [...links.filter((l) => !moved.includes(l)), ...fresh.map((p) => ({ story: p.story, map: p.map, demo: p.demo, ...(p.ends ? { ends: p.ends } : {}) }))],
      changes: this.changed(productId, [...moved, ...fresh]),
      dropped: dropped.filter((d) => !fresh.some((p) => p.story === d.story)),
    });
  }

  /** The rounds these stories were in are over. */
  roundsOver(productId: string, stories: string[]): void {
    const { links } = this.get(productId);
    if (!links.some((l) => l.ends && stories.includes(l.story))) return;
    this.change(productId, { links: links.map(({ ends, ...l }) => (ends && !stories.includes(l.story) ? { ...l, ends } : l)) });
  }

  /** The story is not going to be built: its demo no longer waits for it. */
  drop(productId: string, story: string): void {
    const { links, waits, holds, dropped } = this.get(productId);
    if (dropped.some((d) => d.story === story)) return;
    const gone = links.filter((l) => l.story === story);
    this.change(productId, {
      links: links.filter((l) => l.story !== story), changes: this.changed(productId, gone),
      waits: waits.filter((w) => w.story !== story), holds: holds.filter((h) => h.story !== story),
      dropped: [...dropped, { story, at: this.now() }],
    });
  }

  private changed(productId: string, demos: Array<{ map: string; demo: string }>): DemoChange[] {
    const at = this.now();
    const now = [...new Map(demos.map((d) => [`${d.map}/${d.demo}`, { map: d.map, demo: d.demo, at }])).values()];
    return [...this.get(productId).changes.filter((c) => !now.some((n) => n.map === c.map && n.demo === c.demo)), ...now];
  }

  /** Whom a story waits for, or null when it waits for nobody any more. */
  wait(productId: string, story: string, wait: { on: string; reason: string } | null): void {
    const { waits } = this.get(productId);
    const was = waits.find((w) => w.story === story);
    if (!was && !wait) return;
    if (was && wait && was.on === wait.on && was.reason === wait.reason) return;
    this.change(productId, { waits: [...waits.filter((w) => w.story !== story), ...(wait ? [{ story, on: wait.on, reason: wait.reason, since: this.now() }] : [])] });
  }

  /** What Flo was just answered: these stories started or are done, and these wait. The first wait for nobody. */
  planned(productId: string, started: string[], waiting: Array<{ story: string; reason: string }>): void {
    const { holds, waits } = this.get(productId);
    const at = this.now();
    const held: StoryHold[] = waiting.map((w) => holds.find((h) => h.story === w.story && h.reason === w.reason) ?? { story: w.story, reason: w.reason, since: at });
    const nextHolds = [...holds.filter((h) => !started.includes(h.story) && !waiting.some((w) => w.story === h.story)), ...held];
    const nextWaits = waits.filter((w) => !started.includes(w.story));
    if (nextWaits.length === waits.length && nextHolds.length === holds.length && nextHolds.every((h) => holds.includes(h))) return;
    this.change(productId, { holds: nextHolds, waits: nextWaits });
  }

  check(productId: string, check: Omit<DemoCheck, 'at'>): DemoCheck {
    const { checks } = this.get(productId);
    const was = checks.find((c) => c.map === check.map && c.demo === check.demo);
    const at = this.now();
    const failedAt = check.passed ? was?.failedAt : at;
    const made = { ...check, at, ...(failedAt ? { failedAt } : {}) };
    this.change(productId, { checks: [...checks.filter((c) => c !== was), made] });
    return made;
  }

  signOff(productId: string, signOff: Omit<SignOff, 'id' | 'at'>): SignOff {
    const made = { id: randomUUID(), ...signOff, at: this.now() };
    this.change(productId, { signOffs: [...this.get(productId).signOffs, made] });
    return made;
  }

  delegate(productId: string, delegation: Pick<Delegation, 'map' | 'demo' | 'to' | 'by'>): Delegation {
    const { delegations } = this.get(productId);
    const same = delegations.find((d) => !d.endedAt && d.map === delegation.map && d.demo === delegation.demo && d.to.kind === delegation.to.kind && d.to.id === delegation.to.id);
    if (same) return same;
    const made = { id: randomUUID(), ...delegation, at: this.now() };
    this.change(productId, { delegations: [...delegations, made] });
    return made;
  }

  endDelegation(productId: string, map: string, id: string, by: string): Delegation | null {
    const { delegations } = this.get(productId);
    const found = delegations.find((d) => d.id === id && d.map === map);
    if (!found || found.endedAt) return found ?? null;
    const ended = { ...found, endedAt: this.now(), endedBy: by };
    this.change(productId, { delegations: delegations.map((d) => (d === found ? ended : d)) });
    return ended;
  }

  /** The team's own words for what the interaction is; empty text goes back to the map's steps, also from words on an earlier map. */
  interaction(productId: string, interaction: Omit<Interaction, 'at'>): void {
    const others = this.get(productId).interactions.filter((i) => i.map !== interaction.map || i.demo !== interaction.demo);
    this.change(productId, { interactions: [...others, { ...interaction, at: this.now() }] });
  }
}
