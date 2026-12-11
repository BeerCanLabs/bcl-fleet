// Usage:
//   node portal/src/epicmap/cli.ts check  <map.yaml> [--epic-stories "#1,#2"]   rules + generated files are current
//   node portal/src/epicmap/cli.ts render <map.yaml>                            write <map>.svg and <map>.md beside it
// `render` refuses an invalid map. `check` exits 0 only when every rule passes and the .svg and .md beside the data
// file are byte-identical to a fresh render. Never prints file contents.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { artifactNames, renderMarkdown, renderSvg } from './render.ts';
import { checkEpicMap, parseEpicMap } from './validate.ts';

const [cmd, file, ...rest] = process.argv.slice(2);
if ((cmd !== 'check' && cmd !== 'render') || !file) {
  console.error('usage: node src/epicmap/cli.ts <check|render> <map.yaml> [--epic-stories "#1,#2"]');
  process.exit(2);
}
const base = basename(file).replace(/\.ya?ml$/, '');
const names = artifactNames(base);
const i = rest.indexOf('--epic-stories');
const stories = i >= 0 ? (rest[i + 1] ?? '').split(',').map((s) => s.trim()).filter(Boolean) : undefined;

let map;
try { map = parseEpicMap(readFileSync(file, 'utf8')); } catch (e) { console.log(`ERROR  ${(e as Error).message}`); process.exit(1); }
const r = checkEpicMap(map, stories);
for (const e of r.errors) console.log(`ERROR  ${e}`);
for (const w of r.warnings) console.log(`WARN   ${w}`);
if (!r.ok) { console.log('MAP NOT OK'); process.exit(1); }

const want = { [names.svg]: renderSvg(map), [names.md]: renderMarkdown(map, names.svg) };
if (cmd === 'render') {
  for (const [n, body] of Object.entries(want)) writeFileSync(join(dirname(file), n), body);
  console.log(`wrote ${names.svg} and ${names.md}`);
  process.exit(0);
}
let stale = false;
for (const [n, body] of Object.entries(want)) {
  const p = join(dirname(file), n);
  if (!existsSync(p)) { console.log(`ERROR  ${n} is missing: run render`); stale = true; }
  else if (readFileSync(p, 'utf8') !== body) { console.log(`ERROR  ${n} is not what the data file renders to: run render, never edit generated files`); stale = true; }
}
console.log(stale ? 'MAP NOT OK' : 'MAP OK');
process.exit(stale ? 1 : 0);
