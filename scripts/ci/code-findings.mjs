// Prints what Opengrep found, one a line, and exits 1 when there is anything, or 2 when it read no code (scripts/ci/scan.sh).
import { readFileSync } from 'node:fs';

const [report, off] = process.argv.slice(2);
const { results, paths, errors } = JSON.parse(readFileSync(report, 'utf8'));
const file = (r) => r.path.replace(/^tree\//, '');
const accepted = readFileSync(off, 'utf8').split('\n').map((l) => l.split('#')[0].trim()).filter(Boolean).map((l) => l.split(/\s+/));
const found = results.filter((r) => !accepted.some(([rule, only]) => r.check_id === `rules.${rule}` && (!only || only === file(r))));
for (const r of found) {
  console.log(`${file(r)}:${r.start.line}  ${r.check_id.replace(/^rules\./, '')}\n    ${r.extra.message.replace(/\s+/g, ' ').trim()}`);
}
for (const e of errors) console.log(`note: ${e.message ?? JSON.stringify(e)}`);
console.log(`scan: ${paths.scanned.length} code files, ${found.length} finding(s)`);
process.exitCode = found.length ? 1 : paths.scanned.length ? 0 : 2;
