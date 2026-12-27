// The one fleet install path (docs/it/install-path.md): node fleet/cli.ts <factory-url>
// Signs in as admin, then runs the same install as `factory fleet install`: the six fleet agents
// Flo, Archie, Cody, Rev, Tessa and Thanos, each with a catalog model and its own GitHub App plan,
// and the check that Chuck Finley is available from the factory house staff. Finley is never registered.

import { runFleet } from '../installer/src/command.ts';
import { requestBody } from '../installer/src/factory.ts';
import { factoryOrigin } from './factory.ts';
import { savedSignInCandidates, signInInteractively, tokenFromEnv, type SignInIo } from './auth.ts';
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
  /** True when standard input is a terminal, so an interactive sign-in can be completed. */
  interactive?: boolean;
  /** How long the install waits for the Portal add-on to run, and how often it reads it (tests). */
  portalTimeoutMs?: number;
  portalPollMs?: number;
}

export interface InstallResult {
  code: number;
  company?: string;
}

export async function installFleet(opts: InstallOptions): Promise<InstallResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const origin = factoryOrigin(opts.factoryUrl);
  opts.io.say(`Factory: ${origin}`);

  // A token in the environment first, then a saved sign-in for this factory (never saved again or printed).
  // The saved sign-ins for this factory, in order; a saved one the factory refuses with HTTP 401 is followed by the next.
  const savedCandidates = savedSignInCandidates(origin, opts.env);
  const fixedToken = opts.token ?? tokenFromEnv(opts.env);
  let token = fixedToken ?? savedCandidates[0];
  if (!token && !opts.interactive) {
    // No token, no saved sign-in and no terminal: never start a sign-in that waits for a person.
    opts.io.err(`The factory session is missing for ${origin}: no FACTORY_TOKEN is set and no saved sign-in was found. `
      + `Set FACTORY_TOKEN (or FACTORY_OPERATOR_TOKEN), sign in once with factory login --url ${origin}, or run node fleet/cli.ts ${origin} from a terminal to sign in. Nothing was written.`);
    return { code: 1 };
  }
  let interactiveSignIn = false;
  if (!token) {
    token = await signInInteractively(origin, opts.io, fetchImpl, opts.env);
    interactiveSignIn = true;
  }
  let bearer = token;
  // Index of the saved sign-in in use; fallback only applies when no token was given or set in the environment.
  let savedIndex = 0;
  const canFallBack = () => fixedToken === undefined && !interactiveSignIn && savedIndex + 1 < savedCandidates.length;

  const sendOnce = async (method: string, path: string, body?: unknown) => {
    const sent = requestBody(body);
    const res = await fetchImpl(`${origin}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json', ...sent.headers },
      ...(sent.body !== undefined ? { body: sent.body } : {}),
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

  const request = async (method: string, path: string, body?: unknown) => {
    let r = await sendOnce(method, path, body);
    while (r.status === 401 && canFallBack()) {
      savedIndex += 1;
      bearer = savedCandidates[savedIndex]!;
      r = await sendOnce(method, path, body);
    }
    return r;
  };

  let result: InstallResult = { code: 1 };
  const code = await runFleet(['install', '--url', origin, '--yes', '--json'], {
    stdout: { write: () => true },
    stderr: { write: (t) => { opts.io.err(String(t)); return true; } },
  }, {
    request,
    env: opts.env,
    fetch: fetchImpl,
    tokens: [bearer, ...savedCandidates],
    portalTimeoutMs: opts.portalTimeoutMs,
    portalPollMs: opts.portalPollMs,
    oneCommand: {
      company: opts.fleet?.company,
      portalImage: opts.fleet?.portalImage,
      reviewerLogin: opts.fleet?.reviewerLogin,
      say: (t) => opts.io.say(t),
      onResult: (r) => { result = r; },
    },
  });
  return { ...result, code };
}

export const INSTALL_USAGE = 'usage: fleet-install <factory-url>';
