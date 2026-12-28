// Reads a scanner's report for scripts/ci/scan.sh, prints what it found, and decides:
// exit 0: everything that had to be read was read, and nothing was found; 1: a finding; 2: something was not read.
//   findings.mjs code <report> <tree> <accepted list>
//   findings.mjs templates <report> <tree> <Trivy's log>
//   findings.mjs image <report> <Dockerfile>
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { isDockerfile } from './base-images.mjs';

const [kind, reportFile, where, extraFile] = process.argv.slice(2);
const report = JSON.parse(readFileSync(reportFile, 'utf8'));
const filesIn = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name)));

let found = 0;
const unread = [];
const say = (at, what, why) => { found += 1; console.log(`${at}  ${what}\n    ${why.replace(/\s+/g, ' ').trim()}`); };

if (kind === 'code') {
  const at = (p) => p.replace(/^tree\//, '');
  const accepted = readFileSync(extraFile, 'utf8').split('\n').map((l) => l.split('#')[0].trim()).filter(Boolean).map((l) => l.split(/\s+/));
  for (const r of report.results) {
    if (accepted.some(([rule, only]) => r.check_id === `rules.${rule}` && (!only || only === at(r.path)))) continue;
    say(`${at(r.path)}:${r.start.line}`, r.check_id.replace(/^rules\./, ''), r.extra.message);
  }
  const read = new Set(report.paths.scanned.map(at));
  const code = filesIn(where).filter((f) => /\.([cm]?[jt]s|[jt]sx|py)$/.test(f) && !/(^|\/)tests?\/|\.test\./.test(f));
  // "not-read <file>" in the accepted list: a file the tool cannot parse, such as one in a newer version of the language.
  const mayMiss = (f) => accepted.some(([rule, only]) => rule === 'not-read' && only === f);
  unread.push(...code.filter((f) => !read.has(f) && !mayMiss(f)));
  for (const e of report.errors) if (!e.path || !mayMiss(at(e.path))) unread.push(e.path ? `${at(e.path)}: ${e.message}` : e.message ?? JSON.stringify(e));
  if (!code.length) unread.push('there is no code here');
  console.log(`scan: ${code.length} code files, ${found} finding(s)`);
} else if (kind === 'templates') {
  const results = report.Results ?? [];
  for (const r of results) for (const m of r.Misconfigurations ?? []) say(`${r.Target}:${m.CauseMetadata?.StartLine ?? 1}`, `${m.ID} ${m.Severity}`, `${m.Title}. ${m.Message}`);
  const read = new Set(results.map((r) => r.Target));
  const templates = filesIn(where).filter((f) => {
    if (isDockerfile(join(where, f))) return true;
    return /\.(ya?ml|json|template)$/.test(f) && !/(^|\/)tests?\//.test(f)
      && /(^|[\s{,])["']?(AWSTemplateFormatVersion["']?\s*:|Type["']?\s*:\s*["']?AWS::)/m.test(readFileSync(join(where, f), 'utf8'));
  });
  unread.push(...templates.filter((f) => !read.has(f)));
  // Terraform is read a folder at a time, and only files with something to check are named. A folder with no resource,
  // such as a module's variables, may be left out. The log names the files that do not parse.
  const terraform = filesIn(where).filter((f) => /\.tf(\.json)?$/.test(f));
  unread.push(...new Set(terraform.filter((f) => /^\s*(resource|data)\s+"/m.test(readFileSync(join(where, f), 'utf8'))).map((f) => dirname(f)).filter((d) => ![...read].some((t) => t === d || dirname(t) === d))));
  for (const [, file] of readFileSync(extraFile, 'utf8').matchAll(/ERROR.*?[Ee]rror parsing file.*?file_path="([^"]+)"/g)) unread.push(`${file}: it does not parse`);
  templates.push(...terraform);
  if (!templates.length) unread.push('there is no template here');
  console.log(`scan: ${templates.length} templates, ${found} finding(s)`);
} else {
  const flaws = (report.Results ?? []).flatMap((r) => r.Vulnerabilities ?? []);
  for (const f of flaws) console.log(`  ${f.Severity.padEnd(8)} ${f.VulnerabilityID}  ${f.PkgName} ${f.InstalledVersion}, fixed in ${f.FixedVersion}`);
  found = flaws.filter((f) => f.Severity === 'CRITICAL').length;
  if (found) console.error(`scan: ${where}: the base image has ${found} critical flaw(s) with a fix; take a newer digest`);
  if (!report.Metadata?.OS?.Family) unread.push(`the operating system of the base image of ${where}`);
}
for (const u of new Set(unread)) console.error(`scan: not read: ${u}`);
process.exitCode = unread.length ? 2 : found ? 1 : 0;
