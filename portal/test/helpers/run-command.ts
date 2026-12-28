// Runs a command without blocking the test process, for tests that also talk to a running portal.
//
// spawnSync stops everything in the test process until the command ends. After five idle seconds the portal closes a
// kept connection; a blocked test does not see that, and its next request fails with "fetch failed". On a busy machine a
// few runs of the command-line tool take that long.
import { spawn } from 'node:child_process';

export interface CommandResult { status: number | null; stdout: string; stderr: string }

export function runNode(args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
