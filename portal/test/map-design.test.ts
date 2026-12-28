import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { renderMap, renderMapHtml } from '../../packages/map-design-system/src/render.ts';
import { rectsOverlap } from '../../packages/map-design-system/src/layout.ts';
import { checkMap } from '../../packages/map-design-system/src/validate.ts';
import { defaultTheme } from '../../packages/map-design-system/src/theme.ts';

const EX = new URL('../../packages/map-design-system/examples/', import.meta.url);
const load = (name: string) => JSON.parse(readFileSync(new URL(name, EX), 'utf8')) as unknown;

const MAPS = [
  'epic-42-map-design-system.json',
  'epic-25-portal-setup.json',
  'initiative-onboarding-planning.json',
  'epic-map-v2.json',
  'initiative-map.json',
  'epic-17-small-work.json',
  'epic-18-grooming.json',
  'epic-40-engagement-loop.json',
];

function boxes(layout: ReturnType<typeof renderMap>['layout']) {
  return [
    ...layout.cards.map((c) => ({ id: `card:${c.card.id}`, x: c.x, y: c.y, w: c.w, h: c.h })),
    ...layout.labels.map((l) => ({ id: `label:${l.lane_id}`, x: l.x, y: l.y, w: l.w, h: l.h })),
    ...layout.phases.map((p) => ({ id: `phase:${p.phase}`, x: p.x, y: p.y, w: p.w, h: p.h })),
  ];
}

test('existing valid initiative and epic JSON renders with no JSON changes', () => {
  for (const name of MAPS) {
    const raw = readFileSync(new URL(name, EX), 'utf8');
    const data = JSON.parse(raw) as unknown;
    const html = renderMapHtml(data);
    assert.match(html, /<!DOCTYPE html>/);
    assert.match(html, /id="detail-panel"/);
    assert.match(html, /id="source-map"/);
    assert.equal(JSON.stringify(data), JSON.stringify(JSON.parse(raw)));
    assert.ok(!/\s(src|href)="https?:/.test(html), `${name} is self-contained`);
  }
});

test('the same JSON and theme produce byte-identical HTML', () => {
  const theme = defaultTheme();
  for (const name of MAPS) {
    const data = load(name);
    assert.equal(renderMapHtml(data, theme), renderMapHtml(data, theme), name);
  }
});

test('a different theme changes the HTML and stays deterministic', () => {
  const data = load('epic-25-portal-setup.json');
  const a = renderMapHtml(data);
  const theme = defaultTheme();
  theme.colors.background = '#ffffff';
  const b = renderMapHtml(data, theme);
  const c = renderMapHtml(data, theme);
  assert.notEqual(a, b);
  assert.equal(b, c);
});

test('example maps lay out without overlapping labels, cards or phase headers', () => {
  for (const name of MAPS) {
    const { layout } = renderMap(load(name));
    const items = boxes(layout);
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        assert.equal(rectsOverlap(items[i]!, items[j]!), false, `${name}: ${items[i]!.id} overlaps ${items[j]!.id}`);
      }
    }
  }
});

test('long lane labels and demo titles wrap, and laid-out boxes do not overlap', () => {
  const data = load('epic-25-portal-setup.json') as {
    lanes: Array<{ name: string }>;
    demos: Array<{ name: string }>;
  };
  data.lanes[0]!.name = 'Guided setup and look with an unusually long lane label that must wrap inside the label column';
  data.demos[0]!.name = 'Guided setup works while signed in and the product owner can read every wrapped word of this long demo title';
  const { html, layout } = renderMap(data);
  assert.ok(layout.labels[0]!.lines.length > 1, 'lane label wraps');
  assert.ok(layout.cards.find((c) => c.card.id === 'ps-guided')!.title.length > 1, 'demo title wraps');
  assert.match(html, /unusually long lane label/);
  const items = boxes(layout);
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      assert.equal(rectsOverlap(items[i]!, items[j]!), false, `${items[i]!.id} overlaps ${items[j]!.id}`);
    }
  }
});

test('six merge demos in one phase do not overlap, in one merge lane or in several', () => {
  type Epic = { lanes: Array<{ id: string; kind: string }>; demos: Array<{ id: string; lane_id: string }>; edges: Array<{ from: string; to: string }> };
  const base = load('../conformance/cases.json') as { bases: Record<string, Epic> };
  for (const laneCount of [1, 2, 6]) {
    const map = structuredClone(base.bases['epic-v3']!);
    const lane = map.lanes.find((l) => l.kind === 'merge')!;
    const demo = map.demos.find((d) => d.lane_id === lane.id)!;
    const edges = map.edges.filter((e) => e.to === demo.id);
    const six = Array.from({ length: 6 }, (_, i) => i);
    map.lanes = [...map.lanes.filter((l) => l !== lane), ...six.slice(0, laneCount).map((i) => ({ ...lane, id: `merge-${i}` }))];
    map.demos = [...map.demos.filter((d) => d !== demo), ...six.map((i) => ({
      ...structuredClone(demo), id: `join-${i}`, demo: map.demos.length + i, lane_id: `merge-${i % laneCount}`,
      name: 'A merge demo with a name long enough to need two lines',
    }))];
    map.edges = six.flatMap((i) => edges.map((e) => ({ ...e, to: `join-${i}` })));
    assert.deepEqual(checkMap(map).errors, []);
    const { layout } = renderMap(map);
    assert.equal(layout.cards.filter((c) => c.merge).length, 6);
    const items = boxes(layout);
    items.forEach((a, i) => items.slice(i + 1).forEach((b) => assert.equal(rectsOverlap(a, b), false, `${laneCount} lanes: ${a.id} overlaps ${b.id}`)));
    assert.ok(items.every((b) => b.y + b.h <= layout.height), 'the page is tall enough');
  }
});

test('initiative maps use Phase headings and keep Layer/Track out of the chrome', () => {
  const html = renderMapHtml(load('initiative-onboarding-planning.json'));
  assert.match(html, /Phase 1/);
  assert.match(html, /Phase 2/);
  assert.match(html, /class="phase-sum">Phase 1:/);
  assert.match(html, /class="phase-sum">Phase 2:/);
  assert.doesNotMatch(html, /class="phase-title">Layer /);
  assert.doesNotMatch(html, /class="phase-sum">Layer /);
  assert.doesNotMatch(html, />Track</);
  assert.match(html, /Select an epic to read it in the sidebar/);
  assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/g, ''), /\bLayer\b/);
});

test('phases are one card wide and parallel demos stack vertically', () => {
  const { layout } = renderMap(load('epic-25-portal-setup.json'));
  const phase1 = layout.cards.filter((c) => c.card.phase === 1 && !c.merge);
  assert.equal(phase1.length, 3);
  assert.ok(phase1.every((c) => c.w === phase1[0]!.w && c.x === phase1[0]!.x));
  const ys = phase1.map((c) => c.y).sort((a, b) => a - b);
  assert.ok(ys[1]! > ys[0]! && ys[2]! > ys[1]!);
});

test('a merge point is a centered choke among the lanes that feed it', () => {
  const { layout } = renderMap(load('epic-25-portal-setup.json'));
  const merge = layout.cards.find((c) => c.card.id === 'ps-save');
  assert.ok(merge?.merge);
  const feed = layout.cards.filter((c) => ['ps-guided', 'ps-repo', 'ps-admin'].includes(c.card.id));
  const top = Math.min(...feed.map((c) => c.y));
  const bot = Math.max(...feed.map((c) => c.y + c.h));
  const mid = (merge!.y + merge!.h / 2);
  assert.ok(mid > top && mid < bot, 'merge sits among feeding lanes');
  const feedMid = (top + bot) / 2;
  assert.ok(Math.abs(mid - feedMid) < 80, 'merge is near the center of the feeding lanes');
});

test('arrows are smooth curves and individually marked', () => {
  const { html, layout } = renderMap(load('epic-25-portal-setup.json'));
  assert.equal(layout.edges.length, 5);
  for (const e of layout.edges) assert.match(e.d, / C /);
  assert.match(html, /data-edge="ps-guided-ps-mockup"/);
  assert.match(html, /data-edge="ps-admin-ps-save"/);
});

test('the demo detail panel holds demo fields from the JSON', () => {
  const html = renderMapHtml(load('epic-42-map-design-system.json'));
  assert.match(html, /id="detail-md-design"/);
  assert.match(html, /Maps look the same and stay readable even with long names/);
  assert.match(html, /Select a demo to read it in the sidebar/);
  assert.match(html, /id="detail-panel"/);
  assert.match(html, /position: sticky/);
});
