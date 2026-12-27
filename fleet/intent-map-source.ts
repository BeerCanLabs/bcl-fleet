// The intent map skill the fleet ships, and keeping it at the latest BeerCanLabs/intent-map main.
// docs/it/install-path.md, "Intent Map as a core skill, and how it updates automatically".
//
// The fleet vendors the whole skill in skills/intent-map (skills/intent-map/SOURCE.md records the commit).
// resolveIntentMap() asks for the latest commit on main. When that is newer than every copy the fleet already
// has, it downloads that commit's archive, checks the archive is that commit, and keeps it under the fleet's
// local state folder. When the latest cannot be read, the newest copy already held is used.
//
// BCL_INTENT_MAP_PIN fixes one reviewed copy instead: a commit and the digest of its files. Nothing newer is looked for,
// and a copy that is not exactly that one is refused (docs/archie-intent-map.md, section 10).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const INTENT_MAP_REPO = 'BeerCanLabs/intent-map';
const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(HERE, '..');
export const VENDORED_DIR = join(REPO_ROOT, 'skills', 'intent-map');

export interface IntentMapCopy {
  /** Commit on BeerCanLabs/intent-map (full, or the short commit recorded in SOURCE.md). */
  commit: string;
  /** The skill's own version (adapters/github-issues/skill.yaml). */
  version: string;
  /** Folder holding the skill's files. */
  dir: string;
  origin: 'vendored' | 'downloaded';
}

export interface IntentMapResolution {
  copy: IntentMapCopy;
  /** Latest commit on main, when it could be read. */
  latest?: string;
  /** True when the copy in use is the latest commit on main. */
  upToDate: boolean;
  /** Why the latest commit could not be read or downloaded, or why the lookup is off. */
  problem?: string;
  vendoredCommit: string;
  checked: boolean;
  /** Set when BCL_INTENT_MAP_PIN chose this copy; its digest was verified. */
  pinned?: { digest: string };
}

/** The pinned copy could not be had exactly as pinned. Callers must stop, not fall back to another copy. */
export class IntentMapPinError extends Error {}

export interface IntentMapPin { commit: string; digest: string }

/** BCL_INTENT_MAP_PIN: `<40-character commit>@sha256:<64-character digest>`. A value that is not that is refused. */
export function intentMapPin(env: NodeJS.ProcessEnv): IntentMapPin | undefined {
  const raw = env.BCL_INTENT_MAP_PIN?.trim();
  if (!raw) return undefined;
  const m = /^([0-9a-f]{40})@sha256:([0-9a-f]{64})$/.exec(raw);
  if (!m) throw new IntentMapPinError('BCL_INTENT_MAP_PIN must be <full commit>@sha256:<digest>. Print it with: node fleet/intent-map-pin.ts <full commit>');
  return { commit: m[1]!, digest: m[2]! };
}

/**
 * SHA-256, hex, over every file of a copy: its path and the SHA-256 of its bytes, in path order. SOURCE.md is the
 * fleet's own note, not part of the skill, so it is left out. A link is refused, because it can point outside the copy.
 */
export function skillDigest(dir: string): string {
  const lines: string[] = [];
  const walk = (at: string, rel: string) => {
    for (const name of readdirSync(at)) {
      const path = rel ? `${rel}/${name}` : name;
      if (path === 'SOURCE.md' || name === '.git' || name === '__pycache__' || name === '.DS_Store') continue;
      const st = lstatSync(join(at, name));
      if (st.isDirectory()) walk(join(at, name), path);
      else if (st.isFile()) lines.push(`${JSON.stringify(path)} ${createHash('sha256').update(readFileSync(join(at, name))).digest('hex')}`);
      else throw new IntentMapPinError(`${path} is not a plain file`);
    }
  };
  walk(dir, '');
  return createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

/** The pinned copy: one already held, or downloaded now. Its digest is checked every time. */
async function pinnedCopy(pin: IntentMapPin, vendored: IntentMapCopy, env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Promise<IntentMapCopy> {
  if (sameCommit(vendored.commit, pin.commit) && skillDigest(vendored.dir) === pin.digest) return { ...vendored, commit: pin.commit };
  const dir = join(cacheRoot(env), 'pinned', pin.commit);
  if (!existsSync(join(dir, 'SKILL.md')) || skillDigest(dir) !== pin.digest) {
    try {
      await downloadCommit(pin.commit, dir, env, fetchImpl);
    } catch (e) {
      throw new IntentMapPinError(`the pinned intent map ${short(pin.commit)} could not be read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const got = skillDigest(dir);
  if (got !== pin.digest) {
    rmSync(dir, { recursive: true, force: true });
    throw new IntentMapPinError(`the files of intent map ${short(pin.commit)} do not match the pinned digest (pinned ${pin.digest.slice(0, 12)}, got ${got.slice(0, 12)})`);
  }
  return { commit: pin.commit, version: skillVersion(dir), dir, origin: 'downloaded' };
}

export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.BCL_FLEET_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'bcl-fleet');
}

export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), 'intent-map');
}

export function short(commit: string): string {
  return commit.slice(0, 7);
}

export function sameCommit(a: string, b: string): boolean {
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

/** The commit recorded in skills/intent-map/SOURCE.md ("... at <sha> ..."). */
export function vendoredCommit(dir = VENDORED_DIR): string {
  const m = /BeerCanLabs\/intent-map at ([0-9a-f]{7,40})/.exec(readFileSync(join(dir, 'SOURCE.md'), 'utf8'));
  if (!m) throw new Error('skills/intent-map/SOURCE.md does not record the intent-map commit');
  return m[1]!;
}

export function skillVersion(dir: string): string {
  for (const f of ['adapters/github-issues/skill.yaml', 'SKILL.md']) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const m = /^version:\s*"?([0-9][^\s"]*)"?\s*$/m.exec(readFileSync(p, 'utf8'));
    if (m) return m[1]!;
  }
  return 'unknown';
}

function vendoredCopy(): IntentMapCopy {
  return { commit: vendoredCommit(), version: skillVersion(VENDORED_DIR), dir: VENDORED_DIR, origin: 'vendored' };
}

interface CacheIndex { copies: Array<{ commit: string; version: string; order: number; savedAt: string; /** Vendored commit when this copy was downloaded as the latest main. */ vendoredAtDownload?: string }> }

function readIndex(env: NodeJS.ProcessEnv): CacheIndex {
  try {
    const v = JSON.parse(readFileSync(join(cacheRoot(env), 'index.json'), 'utf8')) as CacheIndex;
    return Array.isArray(v.copies) ? v : { copies: [] };
  } catch { return { copies: [] }; }
}

function downloadedCopies(env: NodeJS.ProcessEnv): Array<IntentMapCopy & { order: number; vendoredAtDownload?: string }> {
  return readIndex(env).copies
    .filter((c) => existsSync(join(cacheRoot(env), c.commit, 'SKILL.md')))
    .map((c) => ({
      commit: c.commit, version: c.version, dir: join(cacheRoot(env), c.commit), origin: 'downloaded' as const, order: c.order,
      ...(c.vendoredAtDownload ? { vendoredAtDownload: c.vendoredAtDownload } : {}),
    }));
}

async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fn(ctl.signal); } finally { clearTimeout(timer); }
}

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

interface RunResult { status: number | null; stdout: Buffer; stderr: string; error?: Error; timedOut: boolean }

/**
 * Runs git or tar without blocking the process, so a slow lookup in the running Product Portal does not hold up
 * pages or PRD submissions. Same result shape as the spawnSync calls it replaces.
 */
function run(cmd: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'buffer', maxBuffer: 200 * 1024 * 1024, ...opts }, (error, stdout, stderr) => {
      const e = error as (Error & { code?: number | string; killed?: boolean }) | null;
      const status = e ? (typeof e.code === 'number' ? e.code : null) : 0;
      resolve({
        status, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ''), stderr: String(stderr ?? ''),
        ...(e ? { error: e } : {}), timedOut: Boolean(e?.killed),
      });
    });
  });
}

/** Latest commit on main: from a local clone (BCL_INTENT_MAP_SOURCE) or from GitHub. */
export async function latestMainCommit(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<string> {
  const local = env.BCL_INTENT_MAP_SOURCE?.trim();
  if (local) {
    const r = await run('git', ['-C', local, 'rev-parse', 'refs/heads/main'], { timeout: 20_000 });
    if (r.status !== 0) throw new Error(`could not read main in ${local}: ${r.stderr.trim() || r.error?.message || 'git failed'}`);
    return r.stdout.toString('utf8').trim();
  }
  const base = env.BCL_INTENT_MAP_GIT_URL?.trim() || `https://github.com/${INTENT_MAP_REPO}.git`;
  const r = await run('git', ['ls-remote', base, 'refs/heads/main'], { timeout: 20_000, env: gitEnv() });
  const m = /^([0-9a-f]{40})\s/.exec(r.stdout.toString('utf8'));
  if (r.status === 0 && m) return m[1]!;
  if (!env.BCL_INTENT_MAP_GIT_URL) {
    try {
      const res = await withTimeout(15_000, (signal) => fetchImpl(`https://api.github.com/repos/${INTENT_MAP_REPO}/commits/main`, {
        signal, headers: { accept: 'application/vnd.github+json', 'user-agent': 'bcl-fleet' },
      }));
      if (res.ok) {
        const sha = String(((await res.json()) as { sha?: string }).sha ?? '');
        if (/^[0-9a-f]{40}$/.test(sha)) return sha;
      }
      throw new Error(`GitHub did not return the latest intent-map commit (git ls-remote exit ${r.status ?? 'none'}, API HTTP ${res.status})`);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('GitHub did not')) throw e;
      throw new Error(`GitHub could not be reached for the latest intent-map commit (git ls-remote exit ${r.status ?? 'none'})`);
    }
  }
  throw new Error(`could not read main of ${base} (git ls-remote exit ${r.status ?? 'none'})`);
}

/** Puts one commit's whole tree into dest. Checks a GitHub archive is that commit. */
export async function downloadCommit(commit: string, dest: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`);
  const work = mkdtempSync(join(tmpdir(), 'intent-map-dl-'));
  try {
    const tarFile = join(work, 'src.tar');
    const tree = join(work, 'tree');
    mkdirSync(tree);
    const local = env.BCL_INTENT_MAP_SOURCE?.trim();
    if (local) {
      const r = await run('git', ['-C', local, 'archive', '--format=tar', commit]);
      if (r.status !== 0) throw new Error(`git archive ${short(commit)} failed: ${r.stderr.trim()}`);
      writeFileSync(tarFile, r.stdout);
      const x = await run('tar', ['-xf', tarFile, '-C', tree]);
      if (x.status !== 0) throw new Error(`could not unpack intent-map ${short(commit)}`);
    } else {
      const url = env.BCL_INTENT_MAP_ARCHIVE_URL?.trim().replace('{commit}', commit)
        ?? `https://api.github.com/repos/${INTENT_MAP_REPO}/tarball/${commit}`;
      let res: Response;
      try {
        res = await withTimeout(60_000, (signal) => fetchImpl(url, { signal, headers: { 'user-agent': 'bcl-fleet' }, redirect: 'follow' }));
      } catch {
        throw new Error(`downloading intent-map ${short(commit)} failed: GitHub could not be reached`);
      }
      if (!res.ok) throw new Error(`downloading intent-map ${short(commit)} failed (HTTP ${res.status})`);
      writeFileSync(tarFile, Buffer.from(await res.arrayBuffer()));
      const un = join(work, 'unpacked');
      mkdirSync(un);
      const x = await run('tar', ['-xzf', tarFile, '-C', un]);
      if (x.status !== 0) throw new Error(`could not unpack intent-map ${short(commit)}`);
      const tops = readdirSync(un).filter((n) => statSync(join(un, n)).isDirectory());
      if (tops.length !== 1) throw new Error(`the intent-map ${short(commit)} archive has an unexpected layout`);
      const top = tops[0]!;
      const suffix = /-([0-9a-f]{7,40})$/.exec(top)?.[1];
      if (!env.BCL_INTENT_MAP_ARCHIVE_URL && (!suffix || !commit.startsWith(suffix))) {
        throw new Error(`the downloaded archive is ${top}, not intent-map ${short(commit)}`);
      }
      rmSync(tree, { recursive: true });
      renameSync(join(un, top), tree);
    }
    if (!existsSync(join(tree, 'SKILL.md')) || !/^name:\s*intent-map\s*$/m.test(readFileSync(join(tree, 'SKILL.md'), 'utf8'))) {
      throw new Error(`intent-map ${short(commit)} has no SKILL.md named intent-map`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    const stage = `${dest}.tmp-${process.pid}`;
    rmSync(stage, { recursive: true, force: true });
    renameSync(tree, stage);
    rmSync(dest, { recursive: true, force: true });
    renameSync(stage, dest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

let memo: { at: number; key: string; value: IntentMapResolution } | undefined;

export interface ResolveOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Reuse a lookup made in the last few minutes (default 5). */
  maxAgeMs?: number;
  now?: () => number;
}

/**
 * The intent map copy to use now: the latest main of BeerCanLabs/intent-map when it can be read and downloaded,
 * otherwise the newest copy already held (a copy downloaded by an earlier run, or the vendored copy). With
 * BCL_INTENT_MAP_PIN set, exactly the pinned copy, or an IntentMapPinError.
 */
export async function resolveIntentMap(opts: ResolveOptions = {}): Promise<IntentMapResolution> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const key = JSON.stringify([configHome(env), env.BCL_INTENT_MAP_SOURCE, env.BCL_INTENT_MAP_UPDATE, env.BCL_INTENT_MAP_GIT_URL]);
  const pin = intentMapPin(env);
  if (!pin && memo && memo.key === key && now() - memo.at < (opts.maxAgeMs ?? 5 * 60_000)) return memo.value;
  const vendored = vendoredCopy();
  if (pin) {
    return {
      copy: await pinnedCopy(pin, vendored, env, opts.fetch ?? fetch),
      upToDate: false, vendoredCommit: vendored.commit, checked: false, pinned: { digest: pin.digest },
    };
  }
  const held = downloadedCopies(env);
  const newestHeld = (): IntentMapCopy => {
    // A downloaded copy was the latest main when it was downloaded. If the repo's vendored copy has been synced
    // since then, the vendored copy is newer, so a downloaded copy counts only while the vendored commit is the
    // one recorded at its download.
    const last = [...held]
      .filter((c) => c.vendoredAtDownload !== undefined && sameCommit(c.vendoredAtDownload, vendored.commit))
      .sort((a, b) => a.order - b.order).at(-1);
    if (!last) return vendored;
    const { order: _o, vendoredAtDownload: _v, ...copy } = last;
    return copy;
  };
  let value: IntentMapResolution;
  if (env.BCL_INTENT_MAP_UPDATE?.trim().toLowerCase() === 'off') {
    value = { copy: vendored, upToDate: false, vendoredCommit: vendored.commit, checked: false, problem: 'automatic update is off (BCL_INTENT_MAP_UPDATE=off)' };
  } else {
    try {
      const latest = await latestMainCommit(env, opts.fetch ?? fetch);
      const known = [vendored, ...held].find((c) => sameCommit(c.commit, latest));
      if (known) {
        const { order: _o, vendoredAtDownload: _v, ...copy } = known as IntentMapCopy & { order?: number; vendoredAtDownload?: string };
        value = { copy, latest, upToDate: true, vendoredCommit: vendored.commit, checked: true };
      } else {
        const dest = join(cacheRoot(env), latest);
        await downloadCommit(latest, dest, env, opts.fetch ?? fetch);
        const idx = readIndex(env);
        const order = Math.max(0, ...idx.copies.map((c) => c.order)) + 1;
        const version = skillVersion(dest);
        idx.copies = [...idx.copies.filter((c) => c.commit !== latest), { commit: latest, version, order, savedAt: new Date().toISOString(), vendoredAtDownload: vendored.commit }];
        writeFileSync(join(cacheRoot(env), 'index.json'), `${JSON.stringify(idx, null, 2)}\n`);
        value = {
          copy: { commit: latest, version, dir: dest, origin: 'downloaded' },
          latest, upToDate: true, vendoredCommit: vendored.commit, checked: true,
        };
      }
    } catch (e) {
      value = {
        copy: newestHeld(), upToDate: false, vendoredCommit: vendored.commit, checked: true,
        problem: e instanceof Error ? e.message : String(e),
      };
    }
  }
  memo = { at: now(), key, value };
  return value;
}

export function forgetIntentMapLookups(): void { memo = undefined; }

/** One line naming the intent map skill in use. */
export function describeIntentMap(r: IntentMapResolution): string {
  const c = r.copy;
  const head = `Intent Map skill (Archie): intent-map ${c.version} from the intent-map repository at ${short(c.commit)}`;
  const vend = sameCommit(c.commit, r.vendoredCommit) ? '' : `; the repo vendors ${short(r.vendoredCommit)}`;
  if (r.pinned) return `${head} (pinned by BCL_INTENT_MAP_PIN; its digest matches${vend})`;
  if (r.problem) {
    return `${head} (${c.origin === 'vendored' ? 'vendored copy' : 'downloaded by an earlier run'}${vend}; the latest on main could not be checked: ${r.problem})`;
  }
  if (c.origin === 'vendored') return `${head} (latest on main; the vendored copy)`;
  return `${head} (latest on main, downloaded${vend})`;
}

export function intentMapJson(r: IntentMapResolution): Record<string, unknown> {
  return {
    id: 'intent-map', version: r.copy.version, source: INTENT_MAP_REPO, commit: r.copy.commit, copy: r.copy.origin,
    dir: r.copy.dir, vendoredCommit: r.vendoredCommit, latestOnMain: r.latest ?? null, upToDate: r.upToDate,
    ...(r.problem ? { problem: r.problem } : {}), ...(r.pinned ? { pinnedDigest: r.pinned.digest } : {}),
  };
}
