// Local cloud fake (docs/thanos-environments.md sections 3 and 4c): the same parts as the AWS and GCP stacks,
// created on this machine. Networking is a loopback port, the database is a PostgreSQL cluster for this product
// environment, the image store is a builds directory, and hosting is a Node process running the deployed build.

import { spawn } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile, access, readdir, chmod, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { infraUsable, localDir, namesOf, readInfra, type EnvironmentRecord, type InfraRecord } from './record.ts';
import { assertOwner, type Owner } from './ownership.ts';
import { run } from './exec.ts';
import { canSandbox, nodeAndNpm, ownSession, privatePaths, sandboxed, type View } from './sandbox.ts';

export const LOCAL_RESOURCES = [
  { kind: 'local:network', name: 'loopback-port', purpose: 'networking: loopback port' },
  { kind: 'local:database', name: 'postgresql', purpose: 'database: PostgreSQL cluster' },
  { kind: 'local:image-store', name: 'builds', purpose: 'image store: builds directory' },
  { kind: 'local:hosting', name: 'node-process', purpose: 'hosting: Node process' },
];

/**
 * Product code runs with these variables only, plus the ones the environment gives it. An allow-list, so a
 * credential Thanos holds under any name is never passed on.
 */
const APP_VARIABLES = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'];
/** Installing a build's dependencies also runs product code (package scripts); npm needs the network settings too. It gets an empty home folder and a cache of its own. */
const INSTALL_VARIABLES = [...APP_VARIABLES, 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'npm_config_cafile', 'npm_config_https_proxy', 'npm_config_noproxy', 'npm_config_registry'];
/** unshare and pivot_root are among the administrator's programs on some systems. */
const SYSTEM_PATH = [process.env.PATH, '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter(Boolean).join(':');
const CERTIFICATE_FILES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'npm_config_cafile'];

function only(names: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(names.filter((n) => env[n] !== undefined).map((n) => [n, env[n]]));
}

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

const FIRST_PORT = 20_000;
const PORTS = 10_000;

/**
 * A port for a local app or database, which keeps it for as long as the environment is there. From a range that systems
 * with their usual settings never give out by themselves: a port the system chose could be taken by any program's next
 * connection before the server starts, or while the server is stopped for the next deploy.
 */
export async function freePort(pick: () => number = () => FIRST_PORT + randomInt(PORTS)): Promise<number> {
  for (let tries = 0; tries < 200; tries++) {
    const port = pick();
    const free = await new Promise<boolean>((done, fail) => {
      const s = createServer();
      s.once('error', (err: NodeJS.ErrnoException) => (err.code === 'EADDRINUSE' || err.code === 'EACCES' ? done(false) : fail(err)));
      s.listen(port, '127.0.0.1', () => s.close(() => done(true)));
    });
    if (free) return port;
  }
  throw new Error(`no free port from ${FIRST_PORT} to ${FIRST_PORT + PORTS - 1} on this machine`);
}

/** Directory holding the PostgreSQL server programs (initdb, pg_ctl, postgres), or undefined when not installed. */
export async function findPgBin(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const candidates: string[] = [];
  // BCL_PG_BIN names the only directory searched, so a wrong value is reported, not silently replaced.
  if (env.BCL_PG_BIN) return (await exists(join(env.BCL_PG_BIN, 'initdb'))) && (await exists(join(env.BCL_PG_BIN, 'pg_ctl'))) ? env.BCL_PG_BIN : undefined;
  for (const d of (env.PATH ?? '').split(':')) if (d) candidates.push(d);
  try {
    const versions = (await readdir('/usr/lib/postgresql')).sort().reverse();
    for (const v of versions) candidates.push(join('/usr/lib/postgresql', v, 'bin'));
  } catch { /* not a Debian-style install */ }
  for (const c of candidates) if (await exists(join(c, 'initdb')) && await exists(join(c, 'pg_ctl'))) return c;
  return undefined;
}

export const PG_MISSING = 'the PostgreSQL server programs (initdb, pg_ctl) are not installed on this machine; the local cloud fake uses PostgreSQL as its database. Install PostgreSQL (for example the postgresql package) or set BCL_PG_BIN to its bin directory';

/** `password` is the product's, as `app`. `admin` is Thanos's: only he may do what reaches files and programs of this machine. */
interface PgSettings { port: number; password: string; admin?: string }
const ADMIN = 'thanos_admin';
const PG_EARLIER = 'its database was made by an earlier version, which let the product\'s code read your files through it. It is a test database on this machine: run thanos destroy, then thanos apply, to make a new one';

/** Database settings of the local PostgreSQL cluster. The password stays in a private file, never in records. */
async function readPgSettings(dir: string): Promise<PgSettings | undefined> {
  try { return JSON.parse(await readFile(join(dir, 'pg.json'), 'utf8')) as PgSettings; } catch { return undefined; }
}

async function pgRunning(bin: string, dir: string): Promise<boolean> {
  const r = await run(join(bin, 'pg_ctl'), ['status', '-D', join(dir, 'pgdata')], { timeoutMs: 20_000 });
  return r.code === 0;
}

async function startPg(bin: string, dir: string, port: number): Promise<void> {
  if (await pgRunning(bin, dir)) return;
  const r = await run(join(bin, 'pg_ctl'), ['start', '-w', '-t', '60', '-D', join(dir, 'pgdata'), '-l', join(dir, 'postgres.log'),
    '-o', '-p ' + port + ' -c listen_addresses=127.0.0.1 -c unix_socket_directories=' + dir + ' -c fsync=off'], { timeoutMs: 90_000, env: only(APP_VARIABLES) });
  if (r.code !== 0) throw new Error('the local PostgreSQL cluster did not start: ' + (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' '));
}

async function stopPg(dir: string): Promise<void> {
  const bin = await findPgBin();
  if (!bin || !(await exists(join(dir, 'pgdata')))) return;
  if (await pgRunning(bin, dir)) await run(join(bin, 'pg_ctl'), ['stop', '-m', 'fast', '-w', '-D', join(dir, 'pgdata')], { timeoutMs: 60_000 });
}

export async function localPlan(stateDir: string, env: EnvironmentRecord) {
  const infra = await readInfra(stateDir, env.product, env.environment);
  return LOCAL_RESOURCES.map((r) => ({ ...r, action: infraUsable(infra) ? 'no change' : 'create' }));
}

/** The directory is named product-environment, so two pairs can meet (shop + eu-test, shop-eu + test). It says whose it is. */
export async function localAssertOwner(stateDir: string, env: EnvironmentRecord): Promise<void> {
  const dir = localDir(stateDir, env.product, env.environment);
  let owner: Owner | undefined;
  try { owner = JSON.parse(await readFile(join(dir, 'owner.json'), 'utf8')) as Owner; } catch { /* not there, or made before this file existed */ }
  if (owner) assertOwner('the local environment ' + dir, owner, env);
}

export async function localApply(stateDir: string, env: EnvironmentRecord): Promise<InfraRecord> {
  const bin = await findPgBin();
  if (!bin) throw new Error(PG_MISSING);
  const dir = localDir(stateDir, env.product, env.environment);
  await mkdir(join(dir, 'builds'), { recursive: true });
  await writeFile(join(dir, 'owner.json'), JSON.stringify({ product: env.product, environment: env.environment }) + '\n');
  const existing = await readInfra(stateDir, env.product, env.environment);

  // Database: a PostgreSQL cluster for this product environment.
  let pg = await readPgSettings(dir);
  if (pg && !pg.admin && await exists(join(dir, 'pgdata', 'PG_VERSION'))) throw new Error(`${env.product}/${env.environment} cannot be used: ${PG_EARLIER}`);
  if (!pg || !(await exists(join(dir, 'pgdata', 'PG_VERSION')))) {
    pg = { port: await freePort(), password: randomBytes(18).toString('base64url'), admin: randomBytes(18).toString('base64url') };
    await rm(join(dir, 'pgdata'), { recursive: true, force: true });
    const pwFile = join(dir, '.initpw');
    await writeFile(pwFile, pg.admin + '\n', { mode: 0o600 });
    const init = await run(join(bin, 'initdb'), ['-D', join(dir, 'pgdata'), '-U', ADMIN, '--pwfile', pwFile, '--auth=scram-sha-256', '-E', 'UTF8', '--no-locale'], { timeoutMs: 120_000 });
    await rm(pwFile, { force: true });
    if (init.code !== 0) throw new Error('could not create the local PostgreSQL cluster: ' + (init.stderr || init.stdout).trim().split('\n').slice(-2).join(' '));
    await writeFile(join(dir, 'pg.json'), JSON.stringify(pg), { mode: 0o600 });
    await chmod(join(dir, 'pg.json'), 0o600);
  }
  await startPg(bin, dir, pg.port);
  const sql = (text: string) => run(join(bin, 'psql'), ['-h', '127.0.0.1', '-p', String(pg!.port), '-U', ADMIN, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', text], { env: { ...process.env, PGPASSWORD: pg!.admin }, timeoutMs: 30_000 });
  // The product's own user may use its database and nothing else. The password has only letters, digits, - and _.
  const role = await sql(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app') THEN CREATE ROLE app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pg.password}'; END IF; END $$`);
  if (role.code !== 0) throw new Error('could not create the user of the local database: ' + (role.stderr || role.stdout).trim());
  const createdb = await sql("SELECT 1 FROM pg_database WHERE datname = 'app'");
  if (createdb.code !== 0) throw new Error('the local PostgreSQL cluster does not answer');
  if (createdb.stdout.trim() !== '1') {
    const c = await run(join(bin, 'createdb'), ['-h', '127.0.0.1', '-p', String(pg.port), '-U', ADMIN, '-O', 'app', 'app'], { env: { ...process.env, PGPASSWORD: pg.admin }, timeoutMs: 30_000 });
    if (c.code !== 0) throw new Error('could not create the local database app: ' + (c.stderr || c.stdout).trim());
  }

  const port = existing?.port ?? await freePort();
  const p = namesOf(env).prefix;
  const record: InfraRecord = {
    product: env.product, environment: env.environment, cloud: 'local', stack: env.stack, port,
    resources: LOCAL_RESOURCES.map((r) => ({ kind: r.kind, name: p + '-' + r.name, id: r.name === 'loopback-port' ? '127.0.0.1:' + port : r.name === 'postgresql' ? '127.0.0.1:' + pg!.port : join(dir, r.name === 'builds' ? 'builds' : 'server.pid') })),
    appliedAt: new Date().toISOString(),
  };
  return record;
}

async function readPid(dir: string): Promise<number | undefined> {
  try { const n = Number((await readFile(join(dir, 'server.pid'), 'utf8')).trim()); return Number.isInteger(n) && n > 0 ? n : undefined; } catch { return undefined; }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export async function localStopHosting(stateDir: string, env: EnvironmentRecord): Promise<void> {
  const dir = localDir(stateDir, env.product, env.environment);
  const pid = await readPid(dir);
  if (pid && alive(pid)) {
    // The process was started as the leader of its own group, which also holds what it runs in.
    const stop = (signal: NodeJS.Signals) => { try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch { /* already gone */ } } };
    stop('SIGTERM');
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    if (alive(pid)) stop('SIGKILL');
  }
  await rm(join(dir, 'server.pid'), { force: true });
}

export async function localDestroy(stateDir: string, env: EnvironmentRecord): Promise<void> {
  const dir = localDir(stateDir, env.product, env.environment);
  await localStopHosting(stateDir, env);
  await stopPg(dir);
  await rm(dir, { recursive: true, force: true });
}

export interface HealthResult { ok: boolean; status?: number; body?: Record<string, unknown>; reason?: string }

export async function checkHealth(url: string, timeoutMs = 5000): Promise<HealthResult> {
  try {
    const r = await fetch(new URL('/health', url), { signal: AbortSignal.timeout(timeoutMs) });
    let body: Record<string, unknown> = {};
    try { body = await r.json() as Record<string, unknown>; } catch { /* not json */ }
    return { ok: r.ok, status: r.status, body };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
}

/** Install a build's packages. Their scripts run only where they cannot see the person's files; elsewhere they do not run. */
async function installPackages(dir: string, stored: string, view: View, isolated: boolean): Promise<void> {
  const { npmDir } = nodeAndNpm();
  const home = join(dir, 'install-home');
  const cache = join(dir, 'npm-cache');
  const bin = join(home, 'bin');
  await rm(home, { recursive: true, force: true });
  for (const d of [bin, cache]) await mkdir(d, { recursive: true });
  // Package scripts call node, npm and npx by name, wherever those are installed.
  await symlink(process.execPath, join(bin, 'node'));
  if (npmDir) for (const n of ['npm', 'npx']) await symlink(join(npmDir, 'bin', n + '-cli.js'), join(bin, n));
  const args = [(await exists(join(stored, 'package-lock.json'))) ? 'ci' : 'install', '--omit=dev', '--no-audit', '--no-fund', ...(isolated ? [] : ['--ignore-scripts'])];
  const s = isolated ? ownSession(sandboxed({ ...view, write: [stored, home, cache] }, 'npm', args)) : { cmd: 'npm', args };
  const r = await run(s.cmd, s.args, { cwd: stored, env: { ...only(INSTALL_VARIABLES), PATH: [bin, SYSTEM_PATH].join(':'), HOME: home, npm_config_cache: cache, ...(isolated ? { TMPDIR: '/tmp' } : {}) }, timeoutMs: 300_000 });
  await rm(home, { recursive: true, force: true });
  if (r.code !== 0) throw new Error('could not install the build dependencies: ' + (r.stderr || r.stdout).trim().split('\n').slice(-2).join(' '));
}

/** Deploy a build directory (must contain server.ts) to the local environment and wait for health. */
export async function localDeploy(stateDir: string, env: EnvironmentRecord, buildDir: string, sha: string): Promise<{ url: string; databaseReachable: boolean }> {
  const infra = await readInfra(stateDir, env.product, env.environment);
  if (!infra?.port) throw new Error('infrastructure for ' + env.product + '/' + env.environment + ' is not created; run thanos apply first');
  if (!(await exists(join(buildDir, 'server.ts')))) throw new Error('build directory ' + buildDir + ' has no server.ts');
  const dir = localDir(stateDir, env.product, env.environment);
  const pg = await readPgSettings(dir);
  const bin = await findPgBin();
  if (!pg || !bin) throw new Error('the local PostgreSQL database for ' + env.product + '/' + env.environment + ' is not created; run thanos apply first');
  if (!pg.admin) throw new Error(env.product + '/' + env.environment + ' cannot be deployed to: ' + PG_EARLIER);
  // The database may have been stopped since apply (for example a machine restart); start it again.
  await startPg(bin, dir, pg.port);
  // Image store: keep the build by SHA.
  const stored = join(dir, 'builds', sha);
  await rm(stored, { recursive: true, force: true });
  // Links stay as they are written: a package linked inside the build must not point back to where it was copied from.
  await cp(buildDir, stored, { recursive: true, verbatimSymlinks: true });
  // Product code runs from here on. It sees the build and Node, and nothing else of the home folder or of Thanos's state.
  const runDir = join(dir, 'current');
  const certificates = CERTIFICATE_FILES.map((n) => process.env[n]).filter((f): f is string => Boolean(f));
  const view: View = { read: [...nodeAndNpm().keep, ...certificates], write: [stored], hide: privatePaths([stateDir]) };
  const isolated = await canSandbox(view, stored);
  if (!isolated) console.error("this machine cannot keep the product's code away from your files: install scripts do not run, and the product runs with your files in reach (docs/thanos-environments.md section 4)");
  // Dependencies: a build that names packages but has none installed gets them installed, as a Docker build does.
  if (await exists(join(stored, 'package.json')) && !(await exists(join(stored, 'node_modules')))) {
    await installPackages(dir, stored, view, isolated);
  }
  await localStopHosting(stateDir, env);
  // Hosting: run the stored build against the environment database.
  await rm(runDir, { recursive: true, force: true });
  await cp(stored, runDir, { recursive: true, verbatimSymlinks: true });
  const server = isolated ? sandboxed({ ...view, write: [runDir] }, process.execPath, ['server.ts']) : { cmd: process.execPath, args: ['server.ts'] };
  const child = spawn(server.cmd, server.args, {
    cwd: runDir, detached: true, stdio: 'ignore',
    env: { ...only(APP_VARIABLES), PATH: SYSTEM_PATH, ...(isolated ? { TMPDIR: '/tmp' } : {}), PORT: String(infra.port), BUILD_SHA: sha, DB_HOST: '127.0.0.1', DB_PORT: String(pg.port), DB_NAME: 'app', DB_USER: 'app', DB_PASSWORD: pg.password, HOST: '127.0.0.1' },
  });
  child.unref();
  await writeFile(join(dir, 'server.pid'), String(child.pid));
  const url = 'http://127.0.0.1:' + infra.port + '/';
  let last: HealthResult = { ok: false };
  for (let i = 0; i < 40; i++) {
    last = await checkHealth(url, 2000);
    if (last.status !== undefined) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (last.status === undefined) throw new Error('the deployed build did not answer ' + url + 'health');
  const running = last.body?.sha;
  if (last.ok && typeof running === 'string' && running !== sha) throw new Error('the running build reports commit ' + running + ', not the commit being deployed ' + sha);
  return { url, databaseReachable: last.ok && last.body?.database === 'reachable' };
}
