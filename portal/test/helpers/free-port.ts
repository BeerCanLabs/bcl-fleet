// A port for a server whose address must be known before it listens: the portal in its own process, or a portal that is
// told its public address.
//
// Listening on port 0, reading the port and closing again is not safe while other tests run: until the server listens,
// the system may give the same port to another test's server or connection. The ports here are below the range the system
// picks from by itself, and each is claimed with a file, so no other test process uses it. When the address need not be
// known first, listen on port 0 instead.
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Above 10080, which fetch refuses to connect to. */
const FIRST = 11_000;

/** One past the last port to use: the start of the system's own range, where it can be read. */
function end(): number {
  try {
    const low = Number(readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/)[0]);
    if (low >= FIRST + 1_000) return Math.min(low, 32_768);
  } catch { /* not Linux */ }
  return 32_768;
}

// For each user, so tests started by one user do not trip over another's files.
const claims = join(tmpdir(), `bcl-fleet-test-ports-${process.getuid?.() ?? 'user'}`);
const mine = new Set<string>();
process.on('exit', () => { for (const file of mine) try { unlinkSync(file); } catch { /* gone already */ } });

/** Whether nothing listens on the port, on any address of this machine. */
function unused(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, () => probe.close(() => resolve(true)));
  });
}

/** A port that stays this process's own until it ends. */
export async function freePort(): Promise<number> {
  mkdirSync(claims, { recursive: true });
  const size = end() - FIRST;
  const start = Math.floor(Math.random() * size);
  for (let i = 0; i < size; i++) {
    const port = FIRST + ((start + i) % size);
    const file = join(claims, String(port));
    try { closeSync(openSync(file, 'wx')); } catch (err) {
      // Claimed by another test. A claim left by a test that was killed only costs that one port.
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    mine.add(file);
    if (await unused(port)) return port;
  }
  throw new Error('no free port for a test');
}
