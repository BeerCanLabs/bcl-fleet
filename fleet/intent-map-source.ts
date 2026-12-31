// The intent map skill the fleet ships, and keeping it at the latest BeerCanLabs/intent-map main.
// docs/it/install-path.md, "Intent Map as a core skill, and how it updates automatically".
//
// The fleet vendors the whole skill in skills/intent-map (skills/intent-map/SOURCE.md records the commit).
// resolveIntentMap() asks for the latest commit on main. When that is newer than every copy the fleet already
// has, it downloads that commit's archive, checks the archive is that commit, and keeps it under the fleet's
// local state folder. When the latest cannot be read, the newest copy already held is used.

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  /** The version of the factory package built from this commit (packageVersion). */
  version: string;
  /** The version the skill's own repository gives it (adapters/github-issues/skill.yaml). */
  label: string;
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

/** What the fleet itself adds to the package (factory/intent-map). Raised when it changes, so the same commit gets a new version too. */
export function packageRevision(root = REPO_ROOT): number {
  const m = /^# Package revision: ([1-9]\d?)$/m.exec(readFileSync(join(root, 'factory', 'intent-map', 'skill.yaml'), 'utf8'));
  if (!m) throw new Error('factory/intent-map/skill.yaml has no package revision from 1 to 99');
  return Number(m[1]);
}

/**
 * The version of the factory package for one commit: 3.<date>.<time><package revision>, from the commit's own time in UTC.
 * The skill's repository changes without raising its label, and the factory never replaces a version it has. So each commit gets
 * its own version, the same wherever it is built, and a later commit a higher one.
 */
export function packageVersion(committed: Date, revision = packageRevision()): string {
  const t = committed.toISOString().replace(/\D/g, '');
  return `3.${t.slice(0, 8)}.${Number(t.slice(8, 14) + String(revision).padStart(2, '0'))}`;
}

/** When the vendored commit was made, as skills/intent-map/SOURCE.md records it. */
export function vendoredCommitTime(dir = VENDORED_DIR): Date {
  const m = /BeerCanLabs\/intent-map at [0-9a-f]{7,40} \(committed (\S+Z)\)/.exec(readFileSync(join(dir, 'SOURCE.md'), 'utf8'));
  if (!m) throw new Error('skills/intent-map/SOURCE.md does not record when the intent-map commit was made');
  return new Date(m[1]!);
}

/** The version the skill's own repository gives it. */
export function skillLabel(dir: string): string {
  for (const f of ['adapters/github-issues/skill.yaml', 'SKILL.md']) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const m = /^version:\s*"?([0-9][^\s"]*)"?\s*$/m.exec(readFileSync(p, 'utf8'));
    if (m) return m[1]!;
  }
  return 'unknown';
}

function vendoredCopy(): IntentMapCopy {
  return { commit: vendoredCommit(), version: packageVersion(vendoredCommitTime()), label: skillLabel(VENDORED_DIR), dir: VENDORED_DIR, origin: 'vendored' };
}

interface CacheIndex { copies: Array<{ commit: string; /** When the commit was made. A copy an earlier fleet kept has none, and is downloaded again. */ committed?: string; order: number; savedAt: string; /** Vendored commit when this copy was downloaded as the latest main. */ vendoredAtDownload?: string }> }

function readIndex(env: NodeJS.ProcessEnv): CacheIndex {
  try {
    const v = JSON.parse(readFileSync(join(cacheRoot(env), 'index.json'), 'utf8')) as CacheIndex;
    return Array.isArray(v.copies) ? v : { copies: [] };
  } catch { return { copies: [] }; }
}

function downloadedCopies(env: NodeJS.ProcessEnv): Array<IntentMapCopy & { order: number; vendoredAtDownload?: string }> {
  return readIndex(env).copies
    .filter((c) => c.committed && existsSync(join(cacheRoot(env), c.commit, 'SKILL.md')))
    .map((c) => ({
      commit: c.commit, version: packageVersion(new Date(c.committed!)), label: skillLabel(join(cacheRoot(env), c.commit)), dir: join(cacheRoot(env), c.commit), origin: 'downloaded' as const, order: c.order,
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

/** How long finding and downloading the latest commit may take together. After that the copy already held is used. */
const LOOKUP_MS = 45_000;
/** How long GitHub may take to name the latest commit, by git and then by its API. */
const ASK_MS = 10_000;

/** The time one step may take: its own limit, or what is left of the whole lookup. */
const within = (ms: number, until: number): number => Math.max(1, Math.min(ms, until - Date.now()));

/** Latest commit on main: from a local clone (BCL_INTENT_MAP_SOURCE) or from GitHub. */
export async function latestMainCommit(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch, until = Date.now() + LOOKUP_MS): Promise<string> {
  const local = env.BCL_INTENT_MAP_SOURCE?.trim();
  if (local) {
    const r = await run('git', ['-C', local, 'rev-parse', 'refs/heads/main'], { timeout: within(ASK_MS, until) });
    if (r.status !== 0) throw new Error(`could not read main in ${local}: ${r.stderr.trim() || r.error?.message || 'git failed'}`);
    return r.stdout.toString('utf8').trim();
  }
  const base = env.BCL_INTENT_MAP_GIT_URL?.trim() || `https://github.com/${INTENT_MAP_REPO}.git`;
  const r = await run('git', ['ls-remote', base, 'refs/heads/main'], { timeout: within(ASK_MS, until), env: gitEnv() });
  const m = /^([0-9a-f]{40})\s/.exec(r.stdout.toString('utf8'));
  if (r.status === 0 && m) return m[1]!;
  if (!env.BCL_INTENT_MAP_GIT_URL) {
    try {
      // The answer is read inside the limit too: a server that starts to answer and then stalls is given up.
      const [status, sha] = await withTimeout(within(ASK_MS, until), async (signal) => {
        const res = await fetchImpl(`https://api.github.com/repos/${INTENT_MAP_REPO}/commits/main`, {
          signal, headers: { accept: 'application/vnd.github+json', 'user-agent': 'bcl-fleet' },
        });
        return [res.status, res.ok ? String(((await res.json()) as { sha?: string }).sha ?? '') : ''] as const;
      });
      if (/^[0-9a-f]{40}$/.test(sha)) return sha;
      throw new Error(`GitHub did not return the latest intent-map commit (git ls-remote exit ${r.status ?? 'none'}, API HTTP ${status})`);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('GitHub did not')) throw e;
      throw new Error(`GitHub could not be reached for the latest intent-map commit (git ls-remote exit ${r.status ?? 'none'})`);
    }
  }
  throw new Error(`could not read main of ${base} (git ls-remote exit ${r.status ?? 'none'})`);
}

/** Puts one commit's whole tree into dest and says when the commit was made. Checks a GitHub archive is that commit. */
export async function downloadCommit(commit: string, dest: string, env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch, until = Date.now() + LOOKUP_MS): Promise<Date> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a full commit: ${commit}`);
  const work = mkdtempSync(join(tmpdir(), 'intent-map-dl-'));
  try {
    const tarFile = join(work, 'src.tar');
    const tree = join(work, 'tree');
    mkdirSync(tree);
    const local = env.BCL_INTENT_MAP_SOURCE?.trim();
    if (local) {
      const r = await run('git', ['-C', local, 'archive', '--format=tar', commit], { timeout: within(LOOKUP_MS, until) });
      if (r.status !== 0) throw new Error(`git archive ${short(commit)} failed: ${r.stderr.trim()}`);
      writeFileSync(tarFile, r.stdout);
      const x = await run('tar', ['-xf', tarFile, '-C', tree], { timeout: within(LOOKUP_MS, until) });
      if (x.status !== 0) throw new Error(`could not unpack intent-map ${short(commit)}`);
    } else {
      const url = env.BCL_INTENT_MAP_ARCHIVE_URL?.trim().replace('{commit}', commit)
        ?? `https://api.github.com/repos/${INTENT_MAP_REPO}/tarball/${commit}`;
      let res: Response;
      let archive: ArrayBuffer | undefined;
      try {
        // The archive is read inside the limit too: a download that starts and then stalls is given up.
        [res, archive] = await withTimeout(within(LOOKUP_MS, until), async (signal) => {
          const r = await fetchImpl(url, { signal, headers: { 'user-agent': 'bcl-fleet' }, redirect: 'follow' });
          return [r, r.ok ? await r.arrayBuffer() : undefined];
        });
      } catch {
        throw new Error(`downloading intent-map ${short(commit)} failed: GitHub could not be reached`);
      }
      if (!archive) throw new Error(`downloading intent-map ${short(commit)} failed (HTTP ${res.status})`);
      writeFileSync(tarFile, Buffer.from(archive));
      const un = join(work, 'unpacked');
      mkdirSync(un);
      const x = await run('tar', ['-xzf', tarFile, '-C', un], { timeout: within(LOOKUP_MS, until) });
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
    // git archive, which GitHub uses too, gives every file the time of the commit.
    const committed = new Date(Math.floor(statSync(join(tree, 'SKILL.md')).mtimeMs / 1000) * 1000);
    mkdirSync(dirname(dest), { recursive: true });
    const stage = `${dest}.tmp-${process.pid}`;
    rmSync(stage, { recursive: true, force: true });
    renameSync(tree, stage);
    rmSync(dest, { recursive: true, force: true });
    renameSync(stage, dest);
    return committed;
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
 * otherwise the newest copy already held (a copy downloaded by an earlier run, or the vendored copy).
 */
export async function resolveIntentMap(opts: ResolveOptions = {}): Promise<IntentMapResolution> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const update = env.BCL_INTENT_MAP_UPDATE ?? process.env.BCL_INTENT_MAP_UPDATE;
  const key = JSON.stringify([configHome(env), env.BCL_INTENT_MAP_SOURCE, update, env.BCL_INTENT_MAP_GIT_URL]);
  if (memo && memo.key === key && now() - memo.at < (opts.maxAgeMs ?? 5 * 60_000)) return memo.value;
  const vendored = vendoredCopy();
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
  if (update?.trim().toLowerCase() === 'off') {
    value = { copy: vendored, upToDate: false, vendoredCommit: vendored.commit, checked: false, problem: 'automatic update is off (BCL_INTENT_MAP_UPDATE=off)' };
  } else {
    try {
      const until = Date.now() + LOOKUP_MS;
      const latest = await latestMainCommit(env, opts.fetch ?? fetch, until);
      const known = [vendored, ...held].find((c) => sameCommit(c.commit, latest));
      if (known) {
        const { order: _o, vendoredAtDownload: _v, ...copy } = known as IntentMapCopy & { order?: number; vendoredAtDownload?: string };
        value = { copy, latest, upToDate: true, vendoredCommit: vendored.commit, checked: true };
      } else {
        const dest = join(cacheRoot(env), latest);
        const committed = await downloadCommit(latest, dest, env, opts.fetch ?? fetch, until);
        const idx = readIndex(env);
        const order = Math.max(0, ...idx.copies.map((c) => c.order)) + 1;
        idx.copies = [...idx.copies.filter((c) => c.commit !== latest), { commit: latest, committed: committed.toISOString(), order, savedAt: new Date().toISOString(), vendoredAtDownload: vendored.commit }];
        writeFileSync(join(cacheRoot(env), 'index.json'), `${JSON.stringify(idx, null, 2)}\n`);
        value = {
          copy: { commit: latest, version: packageVersion(committed), label: skillLabel(dest), dir: dest, origin: 'downloaded' },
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
  const head = `Intent Map skill (Archie): intent-map ${c.version} from the intent-map repository at ${short(c.commit)}, which calls itself ${c.label}`;
  const vend = sameCommit(c.commit, r.vendoredCommit) ? '' : `; the repo vendors ${short(r.vendoredCommit)}`;
  if (r.problem) {
    return `${head} (${c.origin === 'vendored' ? 'vendored copy' : 'downloaded by an earlier run'}${vend}; the latest on main could not be checked: ${r.problem})`;
  }
  if (c.origin === 'vendored') return `${head} (latest on main; the vendored copy)`;
  return `${head} (latest on main, downloaded${vend})`;
}

export function intentMapJson(r: IntentMapResolution): Record<string, unknown> {
  return {
    id: 'intent-map', version: r.copy.version, label: r.copy.label, source: INTENT_MAP_REPO, commit: r.copy.commit, copy: r.copy.origin,
    dir: r.copy.dir, vendoredCommit: r.vendoredCommit, latestOnMain: r.latest ?? null, upToDate: r.upToDate,
    ...(r.problem ? { problem: r.problem } : {}),
  };
}
