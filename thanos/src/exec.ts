// Run a cloud CLI without a shell. Output is scrubbed of secret-shaped values.

import { spawn } from 'node:child_process';
import { scrub } from './secrets.ts';

export interface ExecResult { code: number; stdout: string; stderr: string; missing: boolean }

export type Exec = (cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number }) => Promise<ExecResult>;

export const run: Exec = (cmd, args, opts = {}) => execWith(true, cmd, args, opts);

/**
 * Like run, but stdout is NOT scrubbed, for reading a short-lived token that is passed straight to another
 * child process and never shown. stderr is still scrubbed.
 */
export const runUnscrubbedStdout: Exec = (cmd, args, opts = {}) => execWith(false, cmd, args, opts);

function execWith(scrubStdout: boolean, cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number }): Promise<ExecResult> {
  return new Promise((resolve) => {
  const child = spawn(cmd, args, { env: opts.env ?? process.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let missing = false;
  const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 120_000);
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('error', (e) => { missing = (e as NodeJS.ErrnoException).code === 'ENOENT'; stderr += e.message; });
  child.on('close', (code) => {
    clearTimeout(timer);
    resolve({ code: code ?? 1, stdout: scrubStdout ? scrub(stdout) : stdout, stderr: scrub(stderr), missing });
  });
});
}
