// One-command fleet install against an existing factory.
// Point at the factory, sign in as admin, register the seven agents. No module path, no extra flags.

import { companyFromHost, COMPANY_SLUG } from './ids.ts';
import { createFactoryClient, factoryOrigin } from './factory.ts';
import { discoverAuth, deviceCodeSignIn, tokenFromEnv, type SignInIo } from './auth.ts';
import { registration } from './register.ts';
import { renameAgents } from './rename.ts';
import { FLEET_AGENTS } from './names.ts';
import { assertAdopterVisible } from './adopter-visible.ts';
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
  company: string;
  created: string[];
  renamed: string[];
  unchanged: string[];
  agents: Array<{ id: string; name: string }>;
}

function companyOf(factoryUrl: string, whoamiCompany: string | undefined, fleetCompany: string | undefined): string {
  if (fleetCompany && COMPANY_SLUG.test(fleetCompany)) return fleetCompany;
  if (whoamiCompany && COMPANY_SLUG.test(whoamiCompany)) return whoamiCompany;
  return companyFromHost(new URL(factoryOrigin(factoryUrl)).host);
}

export async function installFleet(opts: InstallOptions): Promise<InstallResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const origin = factoryOrigin(opts.factoryUrl);
  const discovery = await discoverAuth(origin, fetchImpl);
  opts.io.say(`Factory: ${origin}`);

  let token = opts.token ?? tokenFromEnv(opts.env);
  if (!token) {
    token = await deviceCodeSignIn(discovery, opts.io, fetchImpl);
  }

  const client = createFactoryClient(origin, token, fetchImpl);
  const me = await client.whoami();
  if (!(await client.canAdmitAgents())) {
    throw new Error(`${me.actor} cannot admit agents; sign in as a factory admin`);
  }

  const company = companyOf(origin, me.company, opts.fleet?.company);
  const registered = registration(company, opts.fleet ?? {}, (msg) => opts.io.err(msg));
  assertAdopterVisible(JSON.stringify(registered), 'registration');

  const live = new Map((await client.listAgents()).map((a) => [a.id, a]));
  const created: string[] = [];
  const bound = opts.fleet?.existing_agents ?? {};
  const boundRoles = new Set(
    Object.keys(bound).map((k) => (k === 'ops-leader' || k === 'ops' ? 'ops' : k === 'pr-reviewer' ? 'reviewer' : k)),
  );
  for (const agent of registered.agents) {
    if (boundRoles.has(agent.role)) continue;
    if (live.has(agent.id)) continue;
    const status = await client.createAgent(agent);
    if (status === 'created') created.push(agent.id);
  }
  await client.registerJuror(registered.juror.id, registered.juror.name);

  const rename = await renameAgents(company, {
    listAgents: () => client.listAgents(),
    rename: (id, name) => client.rename(id, name),
  }, opts.fleet ?? {});

  const result: InstallResult = {
    company,
    created,
    renamed: rename.renamed.map((r) => r.id),
    unchanged: rename.unchanged.map((r) => r.id),
    agents: FLEET_AGENTS.map((a) => ({ id: registered.agents.find((x) => x.role === a.role)!.id, name: a.displayName })),
  };
  const summary = [
    `Installed the fleet on ${origin} as ${me.actor}.`,
    ...result.agents.map((a) => `  ${a.name}`),
    `Juror: ${registered.juror.id}`,
  ].join('\n');
  assertAdopterVisible(summary, 'install output');
  opts.io.say(summary);
  return result;
}

export const INSTALL_USAGE = 'usage: fleet-install <factory-url>';
