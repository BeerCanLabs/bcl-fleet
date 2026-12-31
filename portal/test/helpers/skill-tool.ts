// Calls a tool of a skill through one run-skill-tool.py server per test process.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Called { code: number; out: string; err: string }

let server: Promise<string> | undefined;

function start(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'skill-tool-'));
  const path = join(dir, 'socket');
  // Everything here is plain http, and Python would read all of the computer's certificates for each request: half the time of a call.
  const child = spawn('python3', [fileURLToPath(new URL('run-skill-tool.py', import.meta.url)), '--serve', path, join(dir, 'pycache')], {
    env: { PATH: process.env.PATH, SSL_CERT_FILE: '/dev/null', SSL_CERT_DIR: '/dev/null' }, stdio: ['pipe', 'pipe', 'inherit'],
  });
  process.on('exit', () => { child.kill(); rmSync(dir, { recursive: true, force: true }); });
  // It ends when its stdin does, and never keeps the test process alive.
  child.unref();
  (child.stdin as unknown as { unref(): void }).unref();
  return new Promise((ready, failed) => {
    child.on('exit', (code) => failed(new Error(`run-skill-tool.py ended with ${code}`)));
    child.stdout.once('data', () => { (child.stdout as unknown as { unref(): void }).unref(); ready(path); });
  });
}

/** Runs one tool in a process of its own, with this environment and these arguments on stdin. */
export async function skillTool(argv: string[], env: Record<string, string | undefined>, stdin: string): Promise<Called> {
  const path = await (server ??= start());
  return new Promise((done, failed) => {
    let said = '';
    const socket = connect(path, () => socket.write(`${JSON.stringify({ argv, env, stdin })}\n`));
    socket.setEncoding('utf8');
    socket.on('data', (d) => { said += d; });
    socket.on('error', failed);
    socket.on('end', () => {
      try { done(JSON.parse(said) as Called); } catch { failed(new Error(`no answer from run-skill-tool.py for ${argv.join(' ')}`)); }
    });
  });
}
