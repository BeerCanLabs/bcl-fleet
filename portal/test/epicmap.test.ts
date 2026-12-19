import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { renderMarkdown, renderMermaid, renderSvg } from '../src/epicmap/render.ts';
import { checkEpicMap, checkEpicMapText, longestChain, parseEpicMap, type EpicMap, type SharedContractEntry } from '../src/epicmap/validate.ts';

const EX = new URL('../../process/templates/examples/', import.meta.url);
const read = (n: string) => readFileSync(new URL(n, EX), 'utf8');
const yaml = read('epic-map-986.yaml');
const load = (): EpicMap => parseEpicMap(yaml);
const errs = (m: EpicMap) => checkEpicMap(m).errors.join('\n');

test('the worked example has 10 slices in 4 phases and passes every rule', () => {
  const m = load();
  const r = checkEpicMap(m, ['#987', '#988', '#989', '#990', '#991', '#992', '#993', '#994']);
  assert.deepEqual(r.errors, []);
  assert.equal(m.slices.length, 10);
  assert.equal(m.phases.length, 4);
  assert.equal(longestChain(m.slices), 4);
  assert.equal(r.warnings.length, 3); // #987, #988, #990 each span two slices
});

test('golden: the committed SVG and Markdown are exactly what the renderer produces', () => {
  const m = load();
  assert.equal(renderSvg(m), read('epic-map-986.svg'));
  assert.equal(renderMarkdown(m, 'epic-map-986.svg'), read('epic-map-986.md'));
});

test('rendering is deterministic', () => {
  assert.equal(renderSvg(load()), renderSvg(load()));
});

test('the SVG carries the headline, phase headers, cards, chips, working lines', () => {
  const svg = renderSvg(load());
  assert.match(svg, /10 slices \(demos\) · 4 phases \(longest chain\)/);
  assert.match(svg, /A slice waits only on its dependencies/);
  assert.match(svg, /Phase 1 · 4 demos, in parallel/);
  assert.match(svg, /Phase 2 · 1 demo</);
  assert.match(svg, /Demo 10/);
  assert.match(svg, /Depends on/);
  assert.match(svg, /No dependencies/);
  assert.match(svg, /Working at end of phase 4:/);
  assert.ok(!/>Full epic<\/text>/.test(svg), 'no Full epic box');
  assert.ok(!/after 10 demos/.test(svg));
  // arrows only between phase columns: 4 phases -> 3 arrows
  assert.equal((svg.match(/marker-end="url\(#ah\)"/g) ?? []).length, 3);
  assert.ok(!/sprint/i.test(svg));
});

test('the Markdown has the table and a Mermaid fallback with phase subgraphs', () => {
  const md = renderMarkdown(load(), 'epic-map-986.svg');
  assert.match(md, /\| Slice \| Phase \| Name \| Stories \| Demo \| Depends on \|/);
  assert.match(md, /```mermaid\nflowchart LR\n {2}subgraph P1\["Phase 1"\]/);
  assert.match(md, /D1\["Demo 1 · Config in the cloud \(AWS\)"\]/);
  assert.match(md, /D5 --> D9/);
  assert.match(md, /\*\*Working at end of phase 2:\*\*/);
  assert.ok(renderMermaid(load()).includes('D1 --> D5'));
});

test('a slice with no demo line is refused', () => {
  const m = load();
  (m.slices[0] as { demo_line: string }).demo_line = '';
  assert.match(errs(m), /demo_line/);
});

test('a dependency inside the same phase is refused, with a fix', () => {
  const m = load();
  m.slices.find((s) => s.id === 'B')!.depends_on = ['A'];
  assert.match(errs(m), /slice B depends on slice A in the same phase 1/);
});

test('a slice that could run earlier is refused: phase count is the longest chain', () => {
  const m = load();
  m.slices.find((s) => s.id === 'J')!.depends_on = ['A', 'B'];
  assert.match(errs(m), /slice J is in phase 4 but its dependencies only require phase 2/);
  assert.match(errs(m), /longest chain of dependent slices/);
  assert.match(errs(m), /not a calendar or an estimate/);
});

test('phase count must equal the longest dependency chain', () => {
  const m = load();
  for (const s of m.slices) s.depends_on = [];
  const text = errs(m);
  assert.match(text, /this map has 4 phases but the longest chain of dependent slices is 1/);
  assert.match(text, /not a calendar or an estimate/);
  assert.equal(longestChain(m.slices), 1);
});

test('a slice placed before its dependencies is refused', () => {
  const m = load();
  m.slices.find((s) => s.id === 'E')!.phase = 1;
  m.phases = m.phases.filter((p) => p.phase !== 2);
  assert.match(errs(m), /phases must be numbered|same phase|later phase/);
});

test('a story that is in no slice is refused', () => {
  const m = load();
  m.stories.push('#999');
  assert.match(errs(m), /story #999 is not in any slice/);
});

test('a slice that holds a story outside the epic is refused', () => {
  const m = load();
  m.slices[0]!.stories = ['#555'];
  assert.match(errs(m), /#555, which is not one of the epic's stories/);
});

test('demos must be numbered in phase order', () => {
  const m = load();
  const e = m.slices.find((s) => s.id === 'E')!;
  const d = m.slices.find((s) => s.id === 'D')!;
  [e.demo, d.demo] = [d.demo, e.demo]; // Demo 4 now in phase 2, Demo 5 in phase 1
  assert.match(errs(m), /numbered in phase order/);
});

test('demo numbers must be unique and gapless', () => {
  const m = load();
  m.slices[1]!.demo = 1;
  assert.match(errs(m), /Demo 1 is used by both/);
  const m2 = load();
  m2.slices[9]!.demo = 12;
  assert.match(errs(m2), /expected Demo 10, found Demo 12/);
});

test('a dependency cycle, an unknown slice and a missing working line are refused', () => {
  const m = load();
  m.slices.find((s) => s.id === 'A')!.depends_on = ['J'];
  assert.match(errs(m), /later phase|cycle/);
  const m2 = load();
  m2.slices[0]!.depends_on = ['Z'];
  assert.match(errs(m2), /unknown slice Z/);
  const m3 = load();
  m3.phases = m3.phases.filter((p) => p.phase !== 3);
  assert.match(errs(m3), /phases must be numbered|no "working at end" line/);
});

test('the epic issue story list is cross-checked when given', () => {
  const r = checkEpicMap(load(), ['#987', '#988']);
  assert.match(r.errors.join('\n'), /#989, which the epic issue does not list/);
});

test('the blank template is parsed but not valid', () => {
  const blank = readFileSync(new URL('../../process/templates/epic-map.yaml', import.meta.url), 'utf8');
  const r = checkEpicMapText(blank);
  assert.equal(r.ok, false);
});

test('every committed epic map under docs/epic-maps and the examples renders to its committed files', () => {
  const roots = [fileURLToPath(EX), fileURLToPath(new URL('../../docs/epic-maps/', import.meta.url))];
  for (const root of roots) {
    let files: string[] = [];
    try { files = readdirSync(root).filter((f) => (f.endsWith(".yaml") && f.startsWith("epic-map-")) || /^epic-\d+\.yaml$/.test(f)); } catch { continue; }
    for (const f of files) {
      const m = parseEpicMap(readFileSync(root + f, 'utf8'));
      assert.deepEqual(checkEpicMap(m).errors, [], f);
      const base = f.replace(/\.yaml$/, '');
      assert.equal(readFileSync(`${root}${base}.svg`, 'utf8'), renderSvg(m), `${base}.svg is stale`);
      assert.equal(readFileSync(`${root}${base}.md`, 'utf8'), renderMarkdown(m, `${base}.svg`), `${base}.md is stale`);
    }
  }
});

test('no sprint wording in the generated artifacts', () => {
  assert.ok(!/sprint/i.test(renderMarkdown(load(), 'x.svg')));
});

test('the Mermaid fallback has no Full epic node', () => {
  assert.ok(!/full epic/i.test(renderMermaid(load())));
});

// ---- shared_contract: pin names before parallel fan-out -------------------------------------------------------

const pin = (over: Partial<SharedContractEntry> = {}): SharedContractEntry => ({
  name: 'vpc_endpoints_mode',
  kind: 'terraform_input',
  about: 'How VPC interface endpoints are enabled',
  slices: ['A', 'B'],
  ...over,
});

test('a map without shared_contract stays valid and the Markdown omits the table', () => {
  const m = load();
  assert.equal(m.shared_contract, undefined);
  assert.deepEqual(checkEpicMap(m).errors, []);
  const md = renderMarkdown(m, 'epic-map-986.svg');
  assert.ok(!/## Shared contract/.test(md));
  assert.ok(!/\| Name \| Kind \| Slices \| About \|/.test(md));
});

test('an empty shared_contract is valid and the Markdown omits the table', () => {
  const m = load();
  m.shared_contract = [];
  assert.deepEqual(checkEpicMap(m).errors, []);
  assert.ok(!/## Shared contract/.test(renderMarkdown(m, 'x.svg')));
});

test('a valid shared_contract passes and renders as a Markdown table', () => {
  const m = load();
  m.shared_contract = [
    pin(),
    pin({ name: 'enable_cloudflare_tunnel', kind: 'config_key', about: 'Whether the Cloudflare tunnel is on', slices: ['A', 'C'] }),
  ];
  assert.deepEqual(checkEpicMap(m).errors, []);
  const md = renderMarkdown(m, 'epic-map-986.svg');
  assert.match(md, /## Shared contract/);
  assert.match(md, /Pinned names for parallel slices. Use these spellings verbatim./);
  assert.match(md, /\| Name \| Kind \| Slices \| About \|/);
  assert.match(md, /\| `vpc_endpoints_mode` \| terraform_input \| A, B \| How VPC interface endpoints are enabled \|/);
  assert.match(md, /\| `enable_cloudflare_tunnel` \| config_key \| A, C \| Whether the Cloudflare tunnel is on \|/);
  assert.equal(renderSvg(m), renderSvg(load()), 'SVG stays the slice picture; the contract lives in the Markdown table');
});

test('shared_contract entries are validated strictly', () => {
  const missing = load();
  missing.shared_contract = [{ name: 'vpc_endpoints_mode', kind: 'terraform_input', slices: ['A'] } as SharedContractEntry];
  assert.match(errs(missing), /shared_contract\[0\]\.about: required/);

  const badKind = load();
  badKind.shared_contract = [pin({ kind: 'flag' as SharedContractEntry['kind'] })];
  assert.match(errs(badKind), /must be one of/);

  const extra = load();
  extra.shared_contract = [{ ...pin(), note: 'nope' } as SharedContractEntry];
  assert.match(errs(extra), /shared_contract\[0\]\.note: unknown property/);

  const emptySlices = load();
  emptySlices.shared_contract = [pin({ slices: [] })];
  assert.match(errs(emptySlices), /needs at least 1 item/);
});

test('duplicate shared_contract names are refused', () => {
  const m = load();
  m.shared_contract = [pin(), pin({ about: 'A second spelling of the same pin', slices: ['C'] })];
  assert.match(errs(m), /shared_contract name vpc_endpoints_mode is used twice/);
});

test('shared_contract slice references must name slices on the map', () => {
  const unknown = load();
  unknown.shared_contract = [pin({ slices: ['A', 'Z'] })];
  assert.match(errs(unknown), /shared_contract vpc_endpoints_mode lists unknown slice Z/);

  const twice = load();
  twice.shared_contract = [pin({ slices: ['A', 'A'] })];
  assert.match(errs(twice), /shared_contract vpc_endpoints_mode lists slice A twice/);
});

const CLI = fileURLToPath(new URL('../src/epicmap/cli.ts', import.meta.url));
const runCli = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

function writeTempMap(map: EpicMap): string {
  const dir = mkdtempSync(join(tmpdir(), 'epic-map-'));
  const file = join(dir, 'epic-map-986.yaml');
  writeFileSync(file, stringify(map));
  return file;
}

test('cli check accepts a map with a valid shared_contract and refuses a bad one', () => {
  const good = load();
  good.shared_contract = [pin()];
  const goodFile = writeTempMap(good);
  const rendered = runCli(['render', goodFile]);
  assert.equal(rendered.status, 0, rendered.stdout + rendered.stderr);
  const checked = runCli(['check', goodFile]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.match(checked.stdout, /MAP OK/);
  assert.match(readFileSync(goodFile.replace(/\.yaml$/, '.md'), 'utf8'), /## Shared contract/);

  const bad = load();
  bad.shared_contract = [pin(), pin({ slices: ['Z'] })];
  const badFile = writeTempMap(bad);
  const refused = runCli(['check', badFile]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /shared_contract name vpc_endpoints_mode is used twice/);
  assert.match(refused.stdout, /unknown slice Z/);
  assert.match(refused.stdout, /MAP NOT OK/);
});

test('cli check still accepts the committed example with shared_contract omitted', () => {
  const example = fileURLToPath(new URL('../../process/templates/examples/epic-map-986.yaml', import.meta.url));
  const r = runCli(['check', example]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /MAP OK/);
});
