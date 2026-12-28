// One small JSON value that several machines change safely (docs/thanos-environments.md section 5a). A write names
// the version it replaces, and the state bucket itself refuses it when someone else wrote in between; there is no
// lock on any machine. Local fake: numbered files, each created only if it does not exist yet.

import { link, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialChildEnv, resolveCredentialAsync } from './credentials.ts';
import { run, type Exec, type ExecResult } from './exec.ts';
import { localDir, namesOf, type EnvironmentRecord } from './record.ts';

export interface Versioned<T> { value: T; version: string }

export interface SharedStore {
  read<T>(): Promise<Versioned<T> | undefined>;
  /** Write if the stored version is still `replaces` (null: if nothing is stored). False when it is not. */
  write(value: unknown, replaces: string | null): Promise<boolean>;
}

const lastLine = (r: ExecResult) => (r.stderr.trim().split('\n').pop() ?? '').slice(0, 300);

async function withFile<T>(work: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'thanos-shared-'));
  try { return await work(join(dir, 'value.json')); } finally { await rm(dir, { recursive: true, force: true }); }
}

function s3Store(aws: (args: string[]) => Promise<ExecResult>, bucket: string, key: string): SharedStore {
  const at = ['--bucket', bucket, '--key', key];
  return {
    read: <T>() => withFile(async (file) => {
      const r = await aws(['s3api', 'get-object', ...at, file, '--output', 'json']);
      if (r.code !== 0) {
        if (/NoSuchKey/.test(r.stderr)) return undefined;
        throw new Error(`s3://${bucket}/${key} could not be read: ${lastLine(r)}`);
      }
      return { value: JSON.parse(await readFile(file, 'utf8')) as T, version: (JSON.parse(r.stdout) as { ETag: string }).ETag };
    }),
    write: (value, replaces) => withFile(async (file) => {
      await writeFile(file, JSON.stringify(value));
      const r = await aws(['s3api', 'put-object', ...at, '--body', file, '--content-type', 'application/json', ...(replaces === null ? ['--if-none-match', '*'] : ['--if-match', replaces])]);
      if (r.code === 0) return true;
      if (/PreconditionFailed|ConditionalRequestConflict|NoSuchKey/.test(r.stderr)) return false;
      throw new Error(`s3://${bucket}/${key} could not be written: ${lastLine(r)}`);
    }),
  };
}

function gcsStore(gcloud: (args: string[]) => Promise<ExecResult>, bucket: string, key: string): SharedStore {
  const url = `gs://${bucket}/${key}`;
  return {
    async read<T>() {
      for (let i = 0; i < 5; i++) {
        const d = await gcloud(['storage', 'objects', 'describe', url, '--format=value(generation)']);
        if (d.code !== 0) {
          if (/not found: 404|matched no objects/i.test(d.stderr)) return undefined;
          throw new Error(`${url} could not be read: ${lastLine(d)}`);
        }
        const version = d.stdout.trim();
        // This exact generation; when it was replaced in the meantime it is gone, so look again.
        const c = await gcloud(['storage', 'cat', `${url}#${version}`]);
        if (c.code === 0) return { value: JSON.parse(c.stdout) as T, version };
      }
      throw new Error(`${url} could not be read`);
    },
    write: (value, replaces) => withFile(async (file) => {
      await writeFile(file, JSON.stringify(value));
      const r = await gcloud(['storage', 'cp', file, url, '--if-generation-match=' + (replaces ?? '0')]);
      if (r.code === 0) return true;
      if (/HTTPError 412|pre-?condition/i.test(r.stderr)) return false;
      throw new Error(`${url} could not be written: ${lastLine(r)}`);
    }),
  };
}

const DAY = 86_400_000;

export function fileStore(dir: string): SharedStore {
  const versions = async () => (await readdir(dir).catch(() => [] as string[])).map((f) => Number(/^(\d+)\.json$/.exec(f)?.[1])).filter((n) => n > 0).sort((a, b) => b - a);
  return {
    async read<T>() {
      const [n] = await versions();
      return n ? { value: (JSON.parse(await readFile(join(dir, n + '.json'), 'utf8')) as { value: T }).value, version: String(n) } : undefined;
    },
    write: (value, replaces) => withLocal(dir, async (tmp) => {
      const [current] = await versions();
      if (String(current ?? '') !== (replaces ?? '')) return false;
      await writeFile(tmp, JSON.stringify({ value, at: Date.now() }));
      // link fails when the name exists, so of two writers replacing one version, one wins.
      try { await link(tmp, join(dir, (current ?? 0) + 1 + '.json')); } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw e;
      }
      for (const n of (await versions()).slice(20)) {
        const at = await readFile(join(dir, n + '.json'), 'utf8').then((t) => (JSON.parse(t) as { at: number }).at, () => Date.now());
        if (Date.now() - at > DAY) await rm(join(dir, n + '.json'), { force: true });
      }
      return true;
    }),
  };
}

async function withLocal<T>(dir: string, work: (tmp: string) => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const own = await mkdtemp(join(dir, 'w-'));
  try { return await work(join(own, 'value')); } finally { await rm(own, { recursive: true, force: true }); }
}

/** A shared value of a product environment, kept in its state bucket (or on this machine for the local fake). */
export async function sharedStore(stateDir: string, env: EnvironmentRecord, name: string, exec: Exec = run): Promise<SharedStore> {
  if (env.cloud === 'local') return fileStore(join(localDir(stateDir, env.product, env.environment), name));
  const c = await resolveCredentialAsync(env.cloud, env.credentialRef);
  if (!c.ok) throw new Error(`the state bucket cannot be used: ${c.reason}`);
  const bucket = namesOf(env).prefix + '-fleet-state';
  const key = `${name}/${env.environment}.json`;
  // Resolved again for each call: a wait for a turn can outlast a temporary credential.
  const call = async (cmd: string, args: string[]) => {
    const now = await resolveCredentialAsync(env.cloud, env.credentialRef);
    if (!now.ok) throw new Error(`the state bucket cannot be used: ${now.reason}`);
    return exec(cmd, [...args, ...now.args], { env: credentialChildEnv(now) });
  };
  return env.cloud === 'aws'
    ? s3Store((a) => call('aws', [...a, '--region', env.region]), bucket, key)
    : gcsStore((a) => call('gcloud', [...a, '--project', env.account]), bucket, key);
}
