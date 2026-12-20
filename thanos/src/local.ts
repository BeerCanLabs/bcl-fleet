// Local cloud fake (docs/thanos-environments.md section 3): the same parts as the AWS and GCP stacks,
// created on this machine. Networking is a loopback port, the database is a SQLite file, the image store is
// a builds directory, and hosting is a Node process running the deployed build.

import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { localDir, readInfra, resourcePrefix, writeInfra, type EnvironmentRecord, type InfraRecord } from './record.ts';

export const LOCAL_RESOURCES = [
  { kind: 'local:network', name: 'loopback-port', purpose: 'networking: loopback port' },
  { kind: 'local:database', name: 'sqlite', purpose: 'database: SQLite file' },
  { kind: 'local:image-store', name: 'builds', purpose: 'image store: builds directory' },
  { kind: 'local:hosting', name: 'node-process', purpose: 'hosting: Node process' },
];

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

export async function localPlan(stateDir: string, env: EnvironmentRecord) {
  const infra = await readInfra(stateDir, env.product, env.environment);
  return LOCAL_RESOURCES.map((r) => ({ ...r, action: infra ? 'no change' : 'create' }));
}

export async function localApply(stateDir: string, env: EnvironmentRecord): Promise<InfraRecord> {
  const dir = localDir(stateDir, env.product, env.environment);
  await mkdir(join(dir, 'builds'), { recursive: true });
  const dbFile = join(dir, 'database.sqlite');
  const db = new DatabaseSync(dbFile);
  db.exec('CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, created_at TEXT NOT NULL)');
  db.close();
  const existing = await readInfra(stateDir, env.product, env.environment);
  const port = existing?.port ?? await freePort();
  const p = resourcePrefix(env.product, env.environment);
  const record: InfraRecord = {
    product: env.product, environment: env.environment, cloud: 'local', stack: env.stack, port,
    resources: LOCAL_RESOURCES.map((r) => ({ kind: r.kind, name: `${p}-${r.name}`, id: r.name === 'loopback-port' ? `127.0.0.1:${port}` : join(dir, r.name === 'sqlite' ? 'database.sqlite' : r.name === 'builds' ? 'builds' : 'server.pid') })),
    appliedAt: new Date().toISOString(),
  };
  await writeInfra(stateDir, record);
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
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
    if (alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
  await rm(join(dir, 'server.pid'), { force: true });
}

export async function localDestroy(stateDir: string, env: EnvironmentRecord): Promise<void> {
  await localStopHosting(stateDir, env);
  await rm(localDir(stateDir, env.product, env.environment), { recursive: true, force: true });
  await rm(join(stateDir, 'environments', env.product, 'infra', `${env.environment}.json`), { force: true });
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

/** Deploy a build directory (must contain server.ts) to the local environment and wait for health. */
export async function localDeploy(stateDir: string, env: EnvironmentRecord, buildDir: string, sha: string): Promise<{ url: string; databaseReachable: boolean }> {
  const infra = await readInfra(stateDir, env.product, env.environment);
  if (!infra?.port) throw new Error(`infrastructure for ${env.product}/${env.environment} is not created; run thanos apply first`);
  if (!(await exists(join(buildDir, 'server.ts')))) throw new Error(`build directory ${buildDir} has no server.ts`);
  const dir = localDir(stateDir, env.product, env.environment);
  // Image store: keep the build by SHA.
  const stored = join(dir, 'builds', sha);
  await rm(stored, { recursive: true, force: true });
  await cp(buildDir, stored, { recursive: true });
  await localStopHosting(stateDir, env);
  // Hosting: run the stored build against the environment database.
  const runDir = join(dir, 'current');
  await rm(runDir, { recursive: true, force: true });
  await cp(stored, runDir, { recursive: true });
  const child = spawn(process.execPath, ['server.ts'], {
    cwd: runDir, detached: true, stdio: 'ignore',
    env: { ...process.env, PORT: String(infra.port), NOTES_DB: join(dir, 'database.sqlite'), BUILD_SHA: sha },
  });
  child.unref();
  await writeFile(join(dir, 'server.pid'), String(child.pid));
  const url = `http://127.0.0.1:${infra.port}/`;
  let last: HealthResult = { ok: false };
  for (let i = 0; i < 40; i++) {
    last = await checkHealth(url, 2000);
    if (last.status !== undefined) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  if (last.status === undefined) throw new Error(`the deployed build did not answer ${url}health`);
  const running = last.body?.sha;
  if (last.ok && typeof running === 'string' && running !== sha) throw new Error(`the running build reports commit ${running}, not the commit being deployed ${sha}`);
  return { url, databaseReachable: last.ok && last.body?.database === 'reachable' };
}
