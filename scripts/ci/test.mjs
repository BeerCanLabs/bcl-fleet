#!/usr/bin/env node
// Every test suite and type check in the repository, run in parallel, the same way locally and in CI.
//
//   node scripts/ci/test.mjs                  tests and type checks
//   node scripts/ci/test.mjs --tests          tests only
//   node scripts/ci/test.mjs --typecheck      type checks only
//   node scripts/ci/test.mjs --list           the jobs that would run
//   node scripts/ci/test.mjs qa thanos        only the named suites
//
// CI_JOBS sets how many jobs run at once (default: 1.5 per CPU this process may use).
// Each job is one test file, one Python skill's tests, or one type check, so the limit covers all suites together.
// PostgreSQL, which the Thanos and Tessa environment tests use, refuses to run as root, and some portal tests skip
// themselves as root. When started as root, this script therefore copies the repository to a temporary folder and runs
// there as an unprivileged user (CI_TEST_USER, default bcl-ci). CI_TEST_AS_ROOT=1 turns that off.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, delimiter, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/$/, '');
const JOB_TIMEOUT_MS = 10 * 60 * 1000;

/** Test files that need the network, with the reason. In every other one, a connection to another machine fails the file. */
const NEEDS_NETWORK = {
  'scripts/test/scan.test.ts': 'the scans download their rules, their list of known flaws and the base images',
};

// Longest first, so a long file does not start last and keep one CPU busy alone. Order only; every file still runs.
const SLOW = [
  'python-parity.test.ts', 'fleet-skill-packages.test.ts', 'approved-map-stories.test.ts', 'approved-map-chain.test.ts', 'paid-runs.test.ts', 'skill-access.test.ts', 'scan.test.ts',
  'grooming-portal-sees-cli-approvals-live.test.ts', 'tessa.test.ts', 'containment.test.ts', 'install.test.ts', 'saved-signin.test.ts',
  'thanos.test.ts', 'environment.test.ts', 'installer-saved-signin.test.ts', 'review124.test.ts', 'server.test.ts',
];

// Files too long for one job: each runs as this many jobs, which share its tests (portal/test/helpers/in-parts.ts).
const PARTS = { 'portal/test/approved-map-stories.test.ts': 4, 'portal/test/approved-map-chain.test.ts': 2, 'portal/test/paid-runs.test.ts': 2 };

function walk(dir, match, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === '__pycache__') continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, match, out);
    else if (match.test(entry.name)) out.push(path);
  }
  return out;
}

const NODE_TEST = /\.test\.(ts|mts|mjs|js)$/;
const PY_TEST = /^(test_.*|.*_test)\.py$/;
const skills = readdirSync(join(root, 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

// suite name, working directory of its test processes, folders holding its test files
const NODE_SUITES = [
  { suite: 'portal', cwd: 'portal', dirs: ['portal/test'] },
  { suite: 'skills-node', cwd: 'portal', dirs: skills.map((s) => `skills/${s}/test`) },
  { suite: 'fleet', cwd: 'portal', dirs: ['fleet/test'] },
  { suite: 'installer', cwd: 'installer', dirs: ['installer/test'] },
  { suite: 'qa', cwd: 'qa', dirs: ['qa/test'] },
  { suite: 'thanos', cwd: '.', dirs: ['thanos/test'] },
  { suite: 'ci', cwd: '.', dirs: ['scripts/test'] },
];
const TYPECHECKS = ['portal', 'installer', 'qa'];

function allJobs() {
  const jobs = [];
  const claimed = new Set();
  for (const { suite, cwd, dirs } of NODE_SUITES) {
    for (const file of dirs.flatMap((d) => walk(join(root, d), NODE_TEST))) {
      claimed.add(file);
      const name = relative(root, file), parts = PARTS[name] ?? 1;
      for (let n = 1; n <= parts; n++) {
        jobs.push({
          suite, kind: 'node', name: parts > 1 ? `${name} (part ${n} of ${parts})` : name, cwd: join(root, cwd), cmd: process.execPath,
          args: ['--test', '--test-reporter=tap', file], env: parts > 1 ? { TEST_PART: `${n}/${parts}` } : {},
        });
      }
    }
  }
  for (const skill of skills) {
    const files = walk(join(root, 'skills', skill, 'tests'), PY_TEST);
    if (!files.length) continue;
    files.forEach((f) => claimed.add(f));
    jobs.push({ suite: 'python', kind: 'python', name: `skills/${skill}/tests`, cwd: join(root, 'skills', skill), cmd: 'python3', args: ['-m', 'unittest', 'discover', '-v', '-s', 'tests', '-t', '.'] });
  }
  for (const pkg of TYPECHECKS) {
    jobs.push({ suite: 'typecheck', kind: 'typecheck', name: `typecheck ${pkg}`, cwd: join(root, pkg), cmd: 'npm', args: ['run', '--silent', 'typecheck'] });
  }
  // thanos/ has no package of its own: its type check runs with the portal's compiler.
  jobs.push({ suite: 'typecheck', kind: 'typecheck', name: 'typecheck thanos', cwd: root, cmd: join(root, 'portal/node_modules/.bin/tsc'), args: ['-p', join(root, 'thanos/tsconfig.json')] });
  // A test file that no suite picks up would never run: fail instead.
  const orphans = [...walk(root, NODE_TEST), ...walk(root, PY_TEST)].filter((f) => !claimed.has(f));
  return { jobs, orphans: orphans.map((f) => relative(root, f)) };
}

function select(jobs, argv) {
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const names = argv.filter((a) => !a.startsWith('--'));
  const known = new Set(jobs.map((j) => j.suite));
  for (const n of names) if (!known.has(n)) throw new Error(`unknown suite ${n}; suites: ${[...known].join(', ')}`);
  return jobs.filter((j) => (!names.length || names.includes(j.suite))
    && (!flags.has('--tests') || j.kind !== 'typecheck')
    && (!flags.has('--typecheck') || j.kind === 'typecheck'));
}

/** Run again as an unprivileged user in a copy of the repository. Returns undefined when that is not possible. */
function rerunUnprivileged(argv) {
  if (process.getuid?.() !== 0 || process.env.CI_TEST_AS_ROOT === '1' || process.platform !== 'linux') return undefined;
  const user = process.env.CI_TEST_USER || 'bcl-ci';
  // On a developer's machine, go on as root and let the tests that need another user fail. A CI build stops here.
  const stay = (why) => {
    console.warn(`cannot run as ${user} (${why})`);
    return process.env.CODEBUILD_BUILD_ID ? 1 : undefined;
  };
  const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
  if (!run('id', [user]) && !run('useradd', ['--create-home', user])) return stay('the user cannot be created');
  if (!run('runuser', ['-u', user, '--', process.execPath, '--version'])) return stay(`it cannot run ${process.execPath}`);
  const copy = mkdtempSync(join(tmpdir(), 'bcl-ci-'));
  let certs;
  try {
    const shared = [process.env.npm_config_cache].filter(Boolean);
    shared.forEach((d) => mkdirSync(d, { recursive: true }));
    if (!run('cp', ['-a', `${root}/.`, copy]) || !run('chown', ['-R', `${user}:`, copy, ...shared])) return stay('the repository cannot be copied for it');
    const home = spawnSync('getent', ['passwd', user], { encoding: 'utf8' }).stdout.split(':')[5];
    const env = { ...process.env, HOME: home, USER: user, CI_TEST_AS_ROOT: '1' };
    // A certificate file only root can read (a proxy's CA, for example) is copied to where the other user can read it.
    for (const key of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE', 'GIT_SSL_CAINFO', 'npm_config_cafile']) {
      const file = env[key];
      if (!file || run('runuser', ['-u', user, '--', 'test', '-r', file])) continue;
      if (!existsSync(file)) { delete env[key]; continue; }
      certs ??= mkdtempSync(join(tmpdir(), 'bcl-ci-certs-'));
      chmodSync(certs, 0o755);
      env[key] = join(certs, key);
      copyFileSync(file, env[key]);
      chmodSync(env[key], 0o644);
    }
    console.log(`running as ${user} in ${copy} (started as root)`);
    const child = spawnSync('runuser', ['-u', user, '--', process.execPath, join(copy, 'scripts/ci/test.mjs'), ...argv], { stdio: 'inherit', cwd: copy, env });
    return child.status ?? 1;
  } finally {
    rmSync(copy, { recursive: true, force: true });
    if (certs) rmSync(certs, { recursive: true, force: true });
  }
}

/** The settings that keep a test file off the network, and what they wrote down about it (scripts/ci/no-network.mjs). */
function offline(env) {
  const dir = mkdtempSync(join(tmpdir(), 'bcl-offline-'));
  const outside = join(dir, 'outside');
  mkdirSync(join(dir, 'bin'));
  // The real git, also when these tests are themselves run by a test.
  const standIn = join(root, 'scripts/ci/no-network-git');
  const git = (env.PATH ?? '').split(delimiter).map((d) => join(d, 'git')).find((f) => existsSync(f) && basename(realpathSync(f)) !== basename(standIn));
  if (git) {
    writeFileSync(join(dir, 'real-git'), git);
    symlinkSync(standIn, join(dir, 'bin', 'git'));
  }
  env.BCL_NO_NETWORK = outside;
  // These tests reach only servers of their own, without TLS. Python would read every root certificate for each call
  // all the same, which is most of the time of the skills' tests.
  env.SSL_CERT_FILE = '/dev/null';
  env.SSL_CERT_DIR = '/dev/null';
  env.PATH = [join(dir, 'bin'), env.PATH].join(delimiter);
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(join(root, 'scripts/ci/no-network.mjs')).href}`].filter(Boolean).join(' ');
  return () => {
    const seen = existsSync(outside) ? readFileSync(outside, 'utf8').split('\n').filter(Boolean) : [];
    rmSync(dir, { recursive: true, force: true });
    return [...new Set(seen)].map((address) => ({ address, times: seen.filter((s) => s === address).length }));
  };
}

export function runJob(job) {
  return new Promise((done) => {
    const started = Date.now();
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...job.env };
    delete env.NODE_TEST_CONTEXT;
    const reached = job.kind === 'typecheck' || NEEDS_NETWORK[job.name] ? () => [] : offline(env);
    // Its own process group, so a job that runs out of time takes its browsers and servers with it.
    const child = spawn(job.cmd, job.args, { cwd: job.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => {
      out += `\n${job.name}: no result after ${JOB_TIMEOUT_MS / 1000}s; stopped\n`;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, JOB_TIMEOUT_MS);
    child.on('error', (err) => { out += `\n${err.message}\n`; });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ job, code: code ?? 1, out, ms: Date.now() - started, outside: reached(), ...counts(job, out) });
    });
  });
}

function counts(job, out) {
  if (job.kind === 'node') {
    const n = (key) => Number(out.match(new RegExp(`^# ${key} (\\d+)$`, 'm'))?.[1] ?? 0);
    const slow = [];
    const skips = [...out.matchAll(/^\s*ok \d+ - (.*?) # (?:SKIP|TODO)\b ?(.*)$/gm)].map((m) => `${job.name}: ${m[1]}${m[2] ? ` (${m[2]})` : ''}`);
    let name;
    for (const line of out.split('\n')) {
      name = line.match(/^\s*(?:not )?ok \d+ - (.*)$/)?.[1] ?? name;
      const ms = line.match(/^\s*duration_ms: ([\d.]+)/)?.[1];
      if (ms && name) { slow.push({ ms: Number(ms), name: `${job.name}: ${name}` }); name = undefined; }
    }
    return { tests: n('tests'), skipped: n('skipped') + n('todo'), failed: n('fail') + n('cancelled'), slow, skips };
  }
  if (job.kind === 'python') {
    const tests = Number(out.match(/^Ran (\d+) tests?/m)?.[1] ?? 0);
    const skipped = Number(out.match(/skipped=(\d+)/)?.[1] ?? 0);
    const failed = Number(out.match(/failures=(\d+)/)?.[1] ?? 0) + Number(out.match(/errors=(\d+)/)?.[1] ?? 0);
    const skips = [...out.matchAll(/^(\S+) \((\S+)\).*\.\.\. skipped (.*)$/gm)].map((m) => `${job.name}: ${m[1]} (${m[3]})`);
    return { tests, skipped, failed, slow: [], skips };
  }
  return { tests: 0, skipped: 0, failed: 0, slow: [], skips: [] };
}

/** Each failed test of a job with the first line of its error, or the job's last line when no test reported the failure. */
export function failures(job, out) {
  const lines = out.split('\n');
  const found = [];
  if (job.kind === 'node') {
    lines.forEach((line, i) => {
      const name = /^\s*not ok \d+ - (.*)$/.exec(line)?.[1];
      // "todo" tests may fail; a file or suite that fails only because of a test in it adds nothing.
      if (!name || / # TODO\b/.test(name)) return;
      const end = lines.findIndex((l, k) => k > i && /^\s*\.\.\.$/.test(l));
      const block = lines.slice(i + 1, end < 0 ? i + 40 : end);
      if (block.some((l) => /failureType: '(subtestsFailed|testCodeFailure)'/.test(l)) && block.some((l) => /error: '\d+ subtests? failed'/.test(l))) return;
      const at = block.findIndex((l) => /^\s*error: /.test(l));
      const said = at < 0 ? '' : block[at].replace(/^\s*error: /, '');
      const error = /^\|-?$/.test(said) ? block.slice(at + 1).find((l) => l.trim()) ?? '' : said.replace(/^'|'$/g, '');
      // A file that crashed says only "test failed"; what happened is in the comment lines before it, or in how it ended.
      const crash = () => {
        const why = lines.slice(0, i).filter((l) => /^# .*Error\b/.test(l)).at(-1)?.slice(2);
        const ended = block.map((l) => /^\s*(exitCode|signal): (?!~)'?([^']+)'?$/.exec(l)).filter(Boolean).map((m) => `${m[1]} ${m[2]}`).join(', ');
        return why ?? (ended ? `test failed (${ended})` : 'test failed');
      };
      found.push({ name, error: error.trim() === 'test failed' ? crash() : error.trim() });
    });
  } else if (job.kind === 'python') {
    lines.forEach((line, i) => {
      const name = /^(?:FAIL|ERROR): (.*)$/.exec(line)?.[1];
      if (!name) return;
      // The test's docstring, if any, comes before the dashes that start its traceback.
      const start = lines.findIndex((l, k) => k > i && /^-{20,}/.test(l));
      const next = lines.findIndex((l, k) => k > start && /^(={20,}|-{20,}|Ran \d+ tests?)/.test(l));
      const last = lines.slice(start + 1, next < 0 ? undefined : next).filter((l) => /^\S/.test(l) && !l.startsWith('Traceback')).at(0);
      found.push({ name, error: last ?? '' });
    });
  }
  if (job.kind === 'typecheck') for (const l of lines.filter((x) => /error TS\d+/.test(x)).slice(0, 10)) found.push({ name: 'type error', error: l.trim() });
  if (!found.length) found.push({ name: '(no failed test was reported)', error: lines.filter((l) => l.trim()).at(-1)?.trim() ?? 'no output' });
  return found;
}

async function main(argv) {
  const { jobs: every, orphans } = allJobs();
  if (orphans.length) {
    console.error(`test files that no suite runs (add them to scripts/ci/test.mjs):\n  ${orphans.join('\n  ')}`);
    return 1;
  }
  const jobs = select(every, argv.filter((a) => a !== '--list'));
  if (argv.includes('--list')) {
    for (const j of jobs) console.log(`${j.suite}\t${j.name}`);
    return 0;
  }
  const delegated = rerunUnprivileged(argv);
  if (delegated !== undefined) return delegated;

  const rank = (j) => { const i = SLOW.indexOf(basename(j.name).replace(/ \(part .*/, '')); return i < 0 ? SLOW.length : i; };
  const queue = [...jobs].sort((a, b) => rank(a) - rank(b));
  // Most slow tests wait on a timeout or a server, so one and a half jobs per CPU keeps the CPUs busy without overloading them.
  const limit = Math.max(1, Number(process.env.CI_JOBS) || Math.floor(availableParallelism() * 1.5));
  console.log(`${queue.length} jobs, ${limit} at a time`);
  const started = Date.now();
  const results = [];
  await Promise.all(Array.from({ length: limit }, async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      const r = await runJob(job);
      // A test job that reports no test did not run its tests, whatever its exit code.
      r.ok = r.code === 0 && r.failed === 0 && !r.outside.length && (job.kind === 'typecheck' || r.tests > 0);
      results.push(r);
      console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${(r.ms / 1000).toFixed(1).padStart(6)}s ${String(r.tests || '').padStart(4)}  ${job.name}`);
      for (const o of r.outside) console.log(`     | reached for the network: ${o.address}, ${o.times} time(s)`);
      if (!r.ok) console.log(r.out.replace(/^/gm, '     | '));
    }
  }));

  console.log('\nsuite          tests  passed  failed  skipped');
  const total = { tests: 0, passed: 0, failed: 0, skipped: 0 };
  for (const suite of new Set(jobs.filter((j) => j.kind !== 'typecheck').map((j) => j.suite))) {
    const rows = results.filter((r) => r.job.suite === suite);
    const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
    const row = { tests: sum('tests'), failed: sum('failed'), skipped: sum('skipped') };
    row.passed = row.tests - row.failed - row.skipped;
    for (const k of Object.keys(total)) total[k] += row[k];
    console.log(`${suite.padEnd(13)}${String(row.tests).padStart(7)}${String(row.passed).padStart(8)}${String(row.failed).padStart(8)}${String(row.skipped).padStart(9)}`);
  }
  console.log(`${'total'.padEnd(13)}${String(total.tests).padStart(7)}${String(total.passed).padStart(8)}${String(total.failed).padStart(8)}${String(total.skipped).padStart(9)}`);
  const slowest = results.flatMap((r) => r.slow).sort((a, b) => b.ms - a.ms).slice(0, 10);
  if (slowest.length) console.log(`\nslowest tests:\n${slowest.map((s) => `  ${(s.ms / 1000).toFixed(1).padStart(6)}s  ${s.name}`).join('\n')}`);
  const skips = results.flatMap((r) => r.skips);
  if (skips.length) console.log(`\nnot run:\n${skips.map((s) => `  ${s}`).join('\n')}`);
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${bad.length ? `FAILED: ${bad.map((r) => r.job.name).join(', ')}` : 'all jobs passed'} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  // Last, so the end of a build log is enough to see what failed.
  for (const r of bad) {
    for (const o of r.outside) console.log(`  ${r.job.name}: reached for the network: ${o.address}\n      give it a stand-in, or import fleet/test/no-lookup.ts when it is the intent map (docs/CODEBUILD_CI.md)`);
    if (r.outside.length && r.code === 0) continue;
    for (const f of failures(r.job, r.out)) console.log(`  ${r.job.name}: ${f.name}\n      ${f.error.slice(0, 300)}`);
  }
  return bad.length ? 1 : 0;
}

// The real path: Node resolves a symlink in import.meta.url, and a script that took itself for imported would run nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
