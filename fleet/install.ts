// The one fleet install path (docs/it/install-path.md): node fleet/cli.ts <factory-url>
// Signs in as admin, then runs the same install as `factory fleet install`: the six fleet agents
// Flow, Archie, Cody, Rev, Tessa and Thanos, each with a catalog model and its own GitHub App plan,
// and the check that Chuck Finley is available from the factory house staff. Finley is never registered.

import { runFleet } from '../installer/src/command.ts';
import { factoryOrigin } from './factory.ts';
import { discoverAuth, deviceCodeSignIn, tokenFromEnv, type SignInIo } from './auth.ts';
import type { FleetNameConfig } from './config.ts';

export interface InstallIo extends SignInIo {
  err: (text: string) => void;
}

export interface InstallOptions {
  factoryUrl: string;
  fleet?: FleetNameConfig;
  token?: string;
  fetchImpl?: typeof fetch;
  io: InstallIo;
  env?: NodeJS.ProcessEnv;
}

export interface InstallResult {
  code: number;
  company?: string;
}

export async function installFleet(opts: InstallOptions): Promise<InstallResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const origin = factoryOrigin(opts.factoryUrl);
  opts.io.say(`Factory: ${origin}`);

  let token = opts.token ?? tokenFromEnv(opts.env);
  if (!token) {
    const discovery = await discoverAuth(origin, fetchImpl);
    token = await deviceCodeSignIn(discovery, opts.io, fetchImpl);
  }
  const bearer = token;

  const request = async (method: string, path: string, body?: unknown) => {
    const res = await fetchImpl(`${origin}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: 'application/json',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = { message: text.slice(0, 200) }; }
    }
    return { status: res.status, body: parsed };
  };

  let result: InstallResult = { code: 1 };
  const code = await runFleet(['install', '--url', origin, '--yes', '--json'], {
    stdout: { write: () => true },
    stderr: { write: (t) => { opts.io.err(String(t)); return true; } },
  }, {
    request,
    env: opts.env,
    fetch: fetchImpl,
    oneCommand: {
      company: opts.fleet?.company,
      say: (t) => opts.io.say(t),
      onResult: (r) => { result = r; },
    },
  });
  return { ...result, code };
}

export const INSTALL_USAGE = 'usage: fleet-install <factory-url>';
