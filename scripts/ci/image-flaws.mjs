// Prints the flaws Trivy found in a base image, one a line, and exits 1 when one is critical (scripts/ci/scan.sh).
import { readFileSync } from 'node:fs';

const [report, dockerfile] = process.argv.slice(2);
const flaws = (JSON.parse(readFileSync(report, 'utf8')).Results ?? []).flatMap((r) => r.Vulnerabilities ?? []);
for (const f of flaws) console.log(`  ${f.Severity.padEnd(8)} ${f.VulnerabilityID}  ${f.PkgName} ${f.InstalledVersion}, fixed in ${f.FixedVersion}`);
const critical = flaws.filter((f) => f.Severity === 'CRITICAL').length;
if (critical) console.error(`scan: ${dockerfile}: the base image has ${critical} critical flaw(s) with a fix; take a newer digest`);
process.exitCode = critical ? 1 : 0;
