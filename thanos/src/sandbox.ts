// Runs a product's code on this machine without the person's files (docs/thanos-environments.md section 4,
// "Product code on this machine"). Linux only, with util-linux. The program gets a disk of its own that holds the
// system's programs, Node and what is named here. Everything else is not there: no home folder, no Thanos state, no
// socket file of another program, no terminal, no other process. The network is the machine's own.

import { existsSync, realpathSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { run } from './exec.ts';

const inside = (path: string, folder: string) => path.startsWith(folder + sep);
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };

/** Where this Node and its npm are, so both run also when they are installed in the home folder. */
export function nodeAndNpm(env: NodeJS.ProcessEnv = process.env): { npmDir?: string; keep: string[] } {
  const npm = [dirname(process.execPath), ...(env.PATH ?? '').split(':')].filter(Boolean).map((d) => join(d, 'npm')).find((f) => existsSync(f));
  const cli = npm && real(npm);
  const npmDir = cli?.endsWith('/bin/npm-cli.js') ? dirname(dirname(cli)) : undefined;
  return { npmDir, keep: [process.execPath, ...(npmDir ? [npmDir] : [])] };
}

/** What must not be seen even where it lies inside a folder of the system: home, `also`, and every credential file Thanos's own variables name. */
export function privatePaths(also: string[], env: NodeJS.ProcessEnv = process.env): string[] {
  const named = Object.entries(env).filter(([k]) => /(_FILE|PASSFILE|CREDENTIALS|_CONFIG|KUBECONFIG|_KEYFILE|_USERCONFIG)$/i.test(k) && !/CERTS?_FILE$|^PKG_CONFIG$/i.test(k)).flatMap(([, v]) => (v ?? '').split(':')).filter((v) => v.startsWith('/'));
  let account: string | undefined;
  try { account = userInfo().homedir; } catch { /* a user id without an account */ }
  const all = [homedir(), account, env.HOME, ...also, ...named].filter((p): p is string => Boolean(p)).map(real);
  return [...new Set(all)].filter((p) => p !== '/' && !p.startsWith('/dev/') && existsSync(p));
}

/** The folders of the operating system. They are seen as they are and cannot be changed. */
const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix'];

// $1 $2: user and group. Then what may be read, --, what may also be changed, --, what to hide, --, the command.
// The new disk is put together in an outer user namespace and the command runs in an inner one, so it cannot undo it.
const SCRIPT = `set -e
uid=$1; gid=$2; here=$PWD; shift 2
new=/sys
mount -t tmpfs -o mode=755 tmpfs $new
at() { if [ -d "$1" ]; then mkdir -p "$new$1"; else mkdir -p "$new$(dirname "$1")"; [ -e "$new$1" ] || : > "$new$1"; fi; }
# Read-only, with every mount below it. A mount's other options stay: they may not be loosened here.
ro() {
  at "$1"; mount --rbind "$1" "$new$1"; closed=
  while read -r _ _ _ _ where options _; do
    # The list writes a space as \\040; printf wants \\0040, or it takes a digit that follows as part of it.
    where=$(printf '%b' "$(printf '%s' "$where" | sed 's/\\\\/\\\\0/g')")
    case "$where" in "$new$1" | "$new$1"/*) mount -o "remount,bind,ro,nosuid,nodev,$(echo ",$options," | sed 's/,rw,/,/; s/,ro,/,/; s/^,*//; s/,*$//')" "$where"; [ "$where" != "$new$1" ] || closed=yes ;; esac
  done < /proc/self/mountinfo
  [ -n "$closed" ]
}
for d in ${SYSTEM.join(' ')}; do
  if [ -L "$d" ]; then ln -s "$(readlink "$d")" "$new$d"; elif [ -d "$d" ]; then ro "$d"; fi
done
mkdir -p $new/tmp $new/dev $new/proc
chmod 1777 $new/tmp
for d in null zero full random urandom; do : > $new/dev/$d; mount --bind /dev/$d $new/dev/$d; done
ln -s /proc/self/fd $new/dev/fd
ln -s /proc/self/fd/0 $new/dev/stdin; ln -s /proc/self/fd/1 $new/dev/stdout; ln -s /proc/self/fd/2 $new/dev/stderr
mkdir -m 1777 $new/dev/shm
mount -t proc proc $new/proc
read_only=
while [ "$1" != -- ]; do read_only="$read_only x"; eval "ro$(echo $read_only | wc -w)=\\$1"; shift; done
shift
writable=
while [ "$1" != -- ]; do writable="$writable x"; eval "rw$(echo $writable | wc -w)=\\$1"; shift; done
shift
while [ "$1" != -- ]; do
  if [ -d "$new$1" ]; then mount -t tmpfs -o mode=755 tmpfs "$new$1"; elif [ -e "$new$1" ]; then mount --bind /dev/null "$new$1"; fi
  shift
done
shift
i=0; for x in $read_only; do i=$((i+1)); eval "p=\\$ro$i"; ro "$p"; done
i=0; for x in $writable; do i=$((i+1)); eval "p=\\$rw$i"; at "$p"; mount --rbind "$p" "$new$p"; done
cd $new
pivot_root . .
umount -l .
cd "$here"
unshare --user --map-user="$uid" --map-group="$gid" -- "$@"
`;

export interface View {
  /** May be read. */
  read: string[];
  /** May be read and changed. The command starts in one of these. */
  write: string[];
  /** Not there, also where it lies inside a folder of the system. */
  hide: string[];
}

/** The command line that runs `cmd` with this view of the disk. */
export function sandboxed(v: View, cmd: string, args: string[]): { cmd: string; args: string[] } {
  const there = (all: string[]) => [...new Set(all.filter((p) => existsSync(p)).flatMap((p) => [real(p), p]))];
  // The name server settings are often a link to a file outside the folders of the system.
  const read = there([...v.read, '/etc/resolv.conf']);
  const hide = v.hide.map(real).filter((p) => !read.includes(p));
  const seen = (p: string) => SYSTEM.some((s) => inside(p, s) || p === s) && !hide.some((h) => inside(p, h));
  const [uid, gid] = [String(process.getuid?.() ?? 0), String(process.getgid?.() ?? 0)];
  return { cmd: 'unshare', args: ['--user', '--map-root-user', '--mount', '--pid', '--fork', '--kill-child', '--', 'sh', '-c', SCRIPT, 'sh', uid, gid, ...read.filter((p) => !seen(p)), '--', ...there(v.write), '--', ...hide, '--', cmd, ...args] };
}

/**
 * In a session of its own: a program that shares the person's terminal could type into it. For a command that is waited
 * for: it ends when this process does, also when that is interrupted. One that is started detached has its own session.
 */
export const ownSession = (s: { cmd: string; args: string[] }) => ({ cmd: 'setsid', args: ['--wait', 'setpriv', '--pdeathsig', 'KILL', s.cmd, ...s.args] });

/** Whether this machine can do it, tried with the same view. A container without user namespaces cannot. */
export async function canSandbox(v: View, cwd: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const s = ownSession(sandboxed(v, process.execPath, ['-e', '']));
  return (await run(s.cmd, s.args, { cwd, env: { PATH: `${process.env.PATH ?? ''}:/usr/sbin:/sbin` }, timeoutMs: 20_000 })).code === 0;
}
