// Runs a product's code on this machine without the person's files (docs/thanos-environments.md section 4,
// "Product code on this machine"). Linux only, with util-linux: the program gets a view of the disk in which the home
// folder, Thanos's state and the credential files he was given are not there, and sees no other process.

import { existsSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { run, type ExecResult } from './exec.ts';

const inside = (path: string, folder: string) => path.startsWith(folder + sep);
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Where this Node and its npm are, so npm runs also when they are installed in the home folder. */
export function nodeAndNpm(env: NodeJS.ProcessEnv = process.env): { npmCli?: string; keep: string[]; path: string } {
  const bin = dirname(process.execPath);
  const npm = [bin, ...(env.PATH ?? '').split(':')].filter(Boolean).map((d) => join(d, 'npm')).find((f) => existsSync(f));
  const cli = npm && real(npm);
  const npmCli = cli?.endsWith('npm-cli.js') ? cli : undefined;
  return { npmCli, keep: [process.execPath, ...(npmCli ? [dirname(dirname(npmCli))] : [])], path: [bin, env.PATH].filter(Boolean).join(':') };
}

/** Files and folders product code must not see: the home folder, `also`, and every credential file Thanos's own variables name. */
export function privatePaths(also: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const named = Object.entries(env).filter(([k, v]) => /(_FILE|CREDENTIALS|_CONFIG|KUBECONFIG|_KEYFILE|_userconfig|SSH_AUTH_SOCK|XDG_RUNTIME_DIR)$/.test(k) && !/CERTS?_FILE$/.test(k) && v?.startsWith('/')).map(([, v]) => v!);
  let account: string | undefined;
  try { account = userInfo().homedir; } catch { /* a user id without an account */ }
  const all = [homedir(), account, env.HOME, ...also, ...named].filter((p): p is string => Boolean(p)).map(real);
  return [...new Set(all)].filter((p) => p !== '/' && !p.startsWith('/dev/') && existsSync(p));
}

// $1 $2: user and group. Then what to keep, --, what to hide, --, the command. The mounts belong to an outer user
// namespace and the command runs in an inner one, so it cannot undo them.
const SCRIPT = `set -e
uid=$1; gid=$2; here=$PWD; shift 2
stash=$(TMPDIR=/tmp mktemp -d)
mount -t tmpfs tmpfs "$stash"
n=0
while [ "$1" != -- ]; do
  n=$((n+1)); eval "keep$n=\\$1"
  if [ -d "$1" ]; then mkdir "$stash/$n"; else : > "$stash/$n"; fi
  mount --rbind "$1" "$stash/$n"; shift
done
shift
while [ "$1" != -- ]; do
  if [ -d "$1" ]; then mount -t tmpfs -o mode=755 tmpfs "$1"; elif [ -e "$1" ]; then mount --bind /dev/null "$1"; fi
  shift
done
shift
i=0
while [ $i -lt $n ]; do
  i=$((i+1)); eval "p=\\$keep$i"
  if [ -d "$stash/$i" ]; then mkdir -p "$p"; else mkdir -p "$(dirname "$p")"; [ -e "$p" ] || : > "$p"; fi
  mount --rbind "$stash/$i" "$p"
done
umount -l "$stash"
mount -t proc proc /proc
cd "$here"
unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
`;

export interface Hidden { hide: string[]; keep: string[] }

/** The command line that runs `cmd` without the hidden paths. `keep` stays visible where it lies inside a hidden folder. */
export function sandboxed(o: Hidden, cmd: string, args: string[]): { cmd: string; args: string[] } {
  const kept = new Set(o.keep.map(real));
  const hide = o.hide.map(real).filter((p) => !kept.has(p));
  const keep = [...new Set(o.keep.filter((p) => existsSync(p)).flatMap((p) => [real(p), p]))].filter((p) => hide.some((h) => inside(p, h)));
  const [uid, gid] = [String(process.getuid?.() ?? 0), String(process.getgid?.() ?? 0)];
  return { cmd: 'unshare', args: ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child', '--', 'sh', '-c', SCRIPT, 'sh', uid, gid, ...keep, '--', ...hide, '--', cmd, ...args] };
}

/** Whether this machine can do it, tried with the same paths. A container without user namespaces cannot. */
export async function canSandbox(o: Hidden, cwd: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const s = sandboxed(o, 'true', []);
  const r: ExecResult = await run(s.cmd, s.args, { cwd, env: { PATH: process.env.PATH }, timeoutMs: 20_000 });
  return r.code === 0;
}

