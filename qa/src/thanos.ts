// The two Thanos commands Tessa runs around a test of the environment he deployed (docs/thanos-environments.md):
// refresh the deployment record before testing, and release her pull request's turn in the environment afterwards.
// A Thanos without these commands is handled: the refresh flag is ignored by it, and it has no turns to release.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const THANOS_CLI = fileURLToPath(new URL('../../thanos/cli.ts', import.meta.url));

export interface ThanosAnswer { code: number; stdout: string; detail: string }

function thanos(cli: string, args: string[], timeoutMs: number): Promise<ThanosAnswer> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => done({ code: 1, stdout, detail: e.message }));
    child.on('close', (code, signal) => {
      const last = stderr.trim().split('\n').pop() ?? '';
      done({ code: code ?? 1, stdout, detail: signal ? `no answer within ${timeoutMs / 1000}s` : last.slice(0, 300) });
    });
  });
}

/** Undefined when the record was refreshed (or nothing was there to refresh); otherwise why it could not be. */
export async function refreshDeployment(cli: string, stateDir: string, product: string, timeoutMs = 120_000): Promise<string | undefined> {
  const r = await thanos(cli, ['deployment', '--product', product, '--refresh', '--state-dir', stateDir], timeoutMs);
  // "no deployment is recorded" is not a refresh failure: the run that follows says so itself.
  return r.code === 0 || r.detail.startsWith('no deployment is recorded') ? undefined : r.detail || `thanos exited ${r.code}`;
}

export interface TurnRelease { released: boolean; detail: string }

/** Thanos releases only the turn of exactly this pull request and commit. */
export async function releaseTurn(cli: string, stateDir: string, product: string, pr: number, sha: string, timeoutMs = 120_000): Promise<TurnRelease> {
  const r = await thanos(cli, ['turn', 'release', '--product', product, '--pr', String(pr), '--sha', sha, '--state-dir', stateDir], timeoutMs);
  if (r.code === 2 && r.detail.startsWith('usage:')) return { released: false, detail: 'this Thanos has no turns' };
  if (r.code !== 0) return { released: false, detail: `the turn was not released: ${r.detail || `thanos exited ${r.code}`}` };
  try {
    const answer = JSON.parse(r.stdout) as TurnRelease;
    return { released: answer.released === true, detail: String(answer.detail) };
  } catch {
    return { released: false, detail: 'the turn was not released: thanos gave no readable answer' };
  }
}
