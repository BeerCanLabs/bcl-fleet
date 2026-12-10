import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { DEFAULTS, resolveConfig } from '../src/config/schema.ts';
import { SecretRejectedError } from '../src/secrets/detect.ts';
import {
  analyzeEpicMap,
  applyEpicMapToMarkdown,
  EpicMapError,
  epicSpecFromMarkdown,
  parseEpicMapMarker,
  type EpicMapErrorCode,
} from '../src/epic-map/map.ts';

const epicExampleMd = readFileSync(new URL('../../process/templates/examples/epic.example.md', import.meta.url), 'utf8');
const skillYaml = readFileSync(new URL('../../skills/epic-map/skill.yaml', import.meta.url), 'utf8');

test('A and C in parallel with B depending on A produces a 2-sprint epic and tracks sprint progress', () => {
  const baseEpic = {
    title: 'Checkout launch',
    stories: ['A', 'B', 'C'],
    slices: [
      { id: 'S1', title: 'Core cart API', demo: 'Customer adds an item on /cart and sees line total.', stories: ['A'] },
      { id: 'S2', title: 'Checkout submit', demo: 'Customer submits /checkout and sees order confirmation.', stories: ['B'] },
      { id: 'S3', title: 'Promo code check', demo: 'Customer enters SAVE10 on /cart and sees 10% discount.', stories: ['C'] },
    ],
  };

  // Wave 1: S1 (A) and S3 (C) can run in the same sprint; S2 (B) waits on S1 via story dependency B -> A.
  const initial = analyzeEpicMap({
    epic: baseEpic,
    stories: [
      { id: 'A', size_hours: 2, status: 'planned' },
      { id: 'B', size_hours: 3, dependencies: ['A'], status: 'planned' },
      { id: 'C', size_hours: 2, status: 'planned' },
    ],
  });

  assert.equal(initial.min_sprints, 2);
  assert.equal(initial.remaining_min_sprints, 2);
  assert.equal(initial.epic_delivered, false);
  assert.equal(initial.total_story_hours, 7);
  assert.deepEqual(initial.ready_slices, ['S1', 'S3']);
  assert.deepEqual(initial.critical_chain, ['S1', 'S2']);
  assert.equal(initial.slices.find((s) => s.id === 'S1')?.wave, 1);
  assert.equal(initial.slices.find((s) => s.id === 'S3')?.wave, 1);
  assert.equal(initial.slices.find((s) => s.id === 'S2')?.wave, 2);
  assert.deepEqual(initial.slices.find((s) => s.id === 'S2')?.depends_on, ['S1']);
  assert.equal(initial.slices.find((s) => s.id === 'S2')?.status, 'blocked');

  // After Sprint 1 finishes A and C, both S1 & S3 are done/demoed, S2 becomes Ready, and 1 sprint remains.
  const afterSprint1 = analyzeEpicMap({
    epic: baseEpic,
    stories: [
      { id: 'A', size_hours: 2, status: 'done' },
      { id: 'B', size_hours: 3, dependencies: ['A'], status: 'planned' },
      { id: 'C', size_hours: 2, status: 'done' },
    ],
  });

  assert.equal(afterSprint1.min_sprints, 2);
  assert.equal(afterSprint1.remaining_min_sprints, 1);
  assert.equal(afterSprint1.epic_delivered, false);
  assert.deepEqual(afterSprint1.ready_slices, ['S2']);
  assert.equal(afterSprint1.slices.find((s) => s.id === 'S1')?.status, 'done');
  assert.equal(afterSprint1.slices.find((s) => s.id === 'S3')?.status, 'done');
  assert.equal(afterSprint1.slices.find((s) => s.id === 'S2')?.status, 'ready');

  // After Sprint 2 finishes B, all stories are done => Epic delivered.
  const delivered = analyzeEpicMap({
    epic: baseEpic,
    stories: [
      { id: 'A', size_hours: 2, status: 'done' },
      { id: 'B', size_hours: 3, dependencies: ['A'], status: 'done' },
      { id: 'C', size_hours: 2, status: 'done' },
    ],
  });

  assert.equal(delivered.epic_delivered, true);
  assert.equal(delivered.remaining_min_sprints, 0);
  assert.deepEqual(delivered.ready_slices, []);
  assert.match(delivered.markdown, /\*\*Epic status:\*\* Delivered/);
});

test('multi-story slice keeps intra-slice dependencies internal and reports in_progress until every story is done', () => {
  const epic = {
    title: 'Account page',
    stories: ['A', 'B', 'C'],
    slices: [
      { id: 'S1', title: 'Orders API + list', demo: 'Customer opens /account and sees 20 orders listed.', stories: ['A', 'B'] },
      { id: 'S2', title: 'Help banner', demo: 'Customer opens /help and sees support hours displayed.', stories: ['C'] },
    ],
  };

  const planned = analyzeEpicMap({
    epic,
    stories: [
      { id: 'A', size_hours: 2, status: 'done' },
      { id: 'B', size_hours: 2, dependencies: ['A'], status: 'planned' },
      { id: 'C', size_hours: 1, status: 'planned' },
    ],
  });

  assert.equal(planned.min_sprints, 1);
  assert.equal(planned.epic_delivered, false);
  assert.deepEqual(planned.slices.find((s) => s.id === 'S1')?.depends_on, []);
  assert.equal(planned.slices.find((s) => s.id === 'S1')?.status, 'in_progress');
  assert.equal(planned.slices.find((s) => s.id === 'S2')?.status, 'ready');
  assert.deepEqual(planned.ready_slices, ['S2']);
});

test('converging 3-sprint DAG applies transitive reduction to visual Mermaid edges while preserving depends_on', () => {
  const result = analyzeEpicMap({
    epic: {
      title: 'Order tracking',
      stories: ['#1', '#2', '#3', '#4'],
      slices: [
        { id: 'S1', title: 'Orders read API', demo: 'GET /orders returns 200 with order rows.', stories: ['#1'] },
        { id: 'S2', title: 'Status filter UI', demo: 'Customer selects Pending on /account and sees 3 rows.', stories: ['#2'], depends_on: ['S1'] },
        { id: 'S3', title: 'CSV export link', demo: 'Customer clicks Export on /account and downloads CSV.', stories: ['#3'], depends_on: ['S1'] },
        {
          id: 'S4',
          title: 'Combined shipment drawer',
          demo: 'Customer opens filtered order row on /account and sees tracking status.',
          stories: ['#4'],
          depends_on: ['S1', 'S2', 'S3'],
        },
      ],
    },
  });

  assert.equal(result.min_sprints, 3);
  assert.equal(result.critical_chain.length, 3);
  const s4 = result.slices.find((s) => s.id === 'S4')!;
  assert.deepEqual(s4.depends_on, ['S1', 'S2', 'S3']);
  assert.deepEqual(s4.visual_depends_on, ['S2', 'S3']);
  assert.doesNotMatch(result.mermaid, /slice_S1 --> slice_S4/);
  assert.match(result.mermaid, /slice_S2 --> slice_S4/);
  assert.match(result.mermaid, /slice_S3 --> slice_S4/);
});

test('stubbed and external merged dependencies do not create blocking slice edges', () => {
  const result = analyzeEpicMap({
    epic: {
      title: 'Stubbed integration',
      stories: ['#10', '#11'],
      slices: [
        { id: 'S1', title: 'Backend feed', demo: 'GET /feed returns 5 sample items in JSON.', stories: ['#10'] },
        { id: 'S2', title: 'Feed widget', demo: 'User opens /home and sees feed widget rendered.', stories: ['#11'] },
      ],
    },
    stories: [
      { id: '#10', size_hours: 2, dependencies: ['#41 (orders API, merged)'], status: 'planned' },
      { id: '#11', size_hours: 2, dependencies: ['#10 (stubbed)', '#99'], status: 'planned' },
    ],
  });

  assert.equal(result.min_sprints, 1);
  assert.deepEqual(result.slices.find((s) => s.id === 'S2')?.depends_on, []);
  assert.deepEqual(result.ready_slices, ['S1', 'S2']);
  assert.equal(result.warnings.some((w) => w.includes('#41')), false);
  assert.equal(result.warnings.some((w) => w.includes('#99')), true);
});

test('oversized story warning reads configured sprint.duration_hours rather than a constant', () => {
  const input = {
    epic: {
      title: 'Large story warning',
      stories: ['#1'],
      slices: [{ id: 'S1', title: 'Report export', demo: 'User clicks Download on /reports and gets report.pdf.', stories: ['#1'] }],
    },
    stories: [{ id: '#1', size_hours: 6, status: 'planned' as const }],
  };

  const defaultResult = analyzeEpicMap(input, DEFAULTS);
  assert.equal(defaultResult.warnings.some((w) => w.includes('sprint.duration_hours (4h)')), true);

  const longerSprint = resolveConfig({ sprint: { duration_hours: 8 } });
  const overrideResult = analyzeEpicMap(input, longerSprint);
  assert.equal(overrideResult.warnings.some((w) => w.includes('sprint.duration_hours')), false);
});

test('rejects cycles, partition violations, vague demos, and secret-shaped inputs', () => {
  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Story cycle',
          stories: ['#1', '#2'],
          slices: [{ id: 'S1', title: 'Both', demo: 'Page shows #1 and #2 items.', stories: ['#1', '#2'] }],
        },
        stories: [
          { id: '#1', dependencies: ['#2'] },
          { id: '#2', dependencies: ['#1'] },
        ],
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'story_cycle',
  );

  // Improper slice grouping creating a mutual cross-slice cycle: S1 (#1 -> #4 in S2) and S2 (#2 -> #1? No, #3 in S2 -> #1 in S1, #2 in S1 -> #3 in S2).
  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Cross-slice cycle',
          stories: ['#1', '#2', '#3', '#4'],
          slices: [
            { id: 'S1', title: 'Slice one', demo: 'Screen shows step 1 and step 4.', stories: ['#1', '#4'] },
            { id: 'S2', title: 'Slice two', demo: 'Screen shows step 2 and step 3.', stories: ['#2', '#3'] },
          ],
        },
        stories: [
          { id: '#2', dependencies: ['#1'] },
          { id: '#4', dependencies: ['#3'] },
        ],
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'slice_cycle',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Unassigned',
          stories: ['#1', '#2'],
          slices: [{ id: 'S1', title: 'Only one', demo: 'Screen shows #1 items.', stories: ['#1'] }],
        },
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'unassigned_story',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Duplicate story',
          stories: ['#1', '#2'],
          slices: [
            { id: 'S1', title: 'One', demo: 'Screen shows #1 items.', stories: ['#1'] },
            { id: 'S2', title: 'Two', demo: 'Screen shows #1 and #2 items.', stories: ['#1', '#2'] },
          ],
        },
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'duplicate_story_in_slices',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Unknown story',
          stories: ['#1'],
          slices: [{ id: 'S1', title: 'One', demo: 'Screen shows #1 and #99 items.', stories: ['#1', '#99'] }],
        },
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'unknown_story',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Unknown dep',
          stories: ['#1'],
          slices: [{ id: 'S1', title: 'One', demo: 'Screen shows #1 items.', stories: ['#1'], depends_on: ['S99'] }],
        },
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'unknown_slice_dependency',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Vague demo',
          stories: ['#1'],
          slices: [{ id: 'S1', title: 'One', demo: 'it works properly', stories: ['#1'] }],
        },
      }),
    (err: unknown) => err instanceof EpicMapError && err.code === 'invalid_slice',
  );

  assert.throws(
    () =>
      analyzeEpicMap({
        epic: {
          title: 'Secret leak',
          stories: ['#1'],
          slices: [
            {
              id: 'S1',
              title: 'Auth token check',
              demo: `Displays token ghp_${'a'.repeat(32)} on /settings`,
              stories: ['#1'],
            },
          ],
        },
      }),
    (err: unknown) => err instanceof SecretRejectedError && err.code === 'secret_rejected',
  );
});

test('escapes reserved Mermaid keywords/characters, preserves $ on idempotent markdown update, and parses epic.example.md', () => {
  const result = analyzeEpicMap({
    epic: {
      title: 'Escaping & $100 test',
      stories: ['#1'],
      slices: [
        {
          id: 'end',
          title: 'Plan "A" | total > 0 and x < 5',
          demo: 'Displays $100 | total > 0 on /billing',
          stories: ['#1'],
        },
      ],
    },
  });

  assert.match(result.mermaid, /slice_end\["end · Wave 1<br\/>Plan 'A' \| total &gt; 0 and x &lt; 5<br\/>#1"\]/);
  assert.match(result.markdown, /\| end \(Plan "A" \\\| total > 0 and x < 5\) \| 1 \| Displays \$100 \\\| total > 0 on \/billing \|/);

  const baseMd = '# Epic: Test\n\n## Slice map\n<!-- Rendered by Archie (skills/epic-map) once stories are broken down -->\n\n## Stories\n- #1 Test\n';
  const once = applyEpicMapToMarkdown(baseMd, result.markdown);
  const twice = applyEpicMapToMarkdown(once, result.markdown);
  assert.equal(once, twice);
  assert.match(once, /Displays \$100/);

  const marker = parseEpicMapMarker(epicExampleMd);
  assert.ok(marker);
  assert.equal(marker.min_sprints, 3);
  assert.deepEqual(marker.ready_slices, ['S1', 'S3']);

  const exampleRecomputed = analyzeEpicMap({ epic: epicSpecFromMarkdown(epicExampleMd) });
  assert.equal(exampleRecomputed.min_sprints, 3);
  assert.equal(applyEpicMapToMarkdown(epicExampleMd, exampleRecomputed.markdown), epicExampleMd);
});

test('skills/epic-map/skill.yaml parses cleanly and declares every EpicMapErrorCode', () => {
  const doc = parse(skillYaml) as { id: string; errors: Array<Record<string, string>> };
  assert.equal(doc.id, 'epic-map');
  const declared = new Set(doc.errors.flatMap((e) => Object.keys(e)));
  const expected: EpicMapErrorCode[] = [
    'secret_rejected',
    'empty_epic',
    'invalid_slice',
    'unassigned_story',
    'duplicate_story_in_slices',
    'unknown_story',
    'unknown_slice_dependency',
    'story_cycle',
    'slice_cycle',
    'model_reply_invalid',
    'config_unavailable',
  ];
  for (const code of expected) {
    assert.ok(declared.has(code), `skill.yaml missing error code ${code}`);
  }
});
