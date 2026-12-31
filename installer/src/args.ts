export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface FleetArgs {
  command: 'install' | 'upgrade' | 'status' | 'approve';
  url?: string;
  answers?: string;
  definition?: string;
  company?: string;
  auth?: 'pkce' | 'device';
  to?: string;
  planOnly: boolean;
  yes: boolean;
  json: boolean;
  verify: boolean;
  unsignedDefinition: boolean;
  /** The cloud the factory runs on, when the operator says so. */
  cloud?: 'aws' | 'gcp';
  /** The Product Portal image, pinned by digest, that the install runs at <factory>/fleet (map d11). */
  portalImage?: string;
  /** How many proxies are in front of the factory, 0 to 8: the portal's PORTAL_TRUSTED_PROXY_COUNT. */
  trustedProxies?: string;
  /** approve: the list to approve, by its id, and the words of the person who said yes to it. Without both, only the list is shown. */
  list?: string;
  toldByPerson?: string;
  /** The reviewer's GitHub login, set on Flo as SDLC_REVIEWER_LOGIN. */
  reviewerLogin?: string;
}

const FLAGS: Record<FleetArgs['command'], { value: string[]; bool: string[] }> = {
  install: { value: ['--url', '--answers', '--definition', '--company', '--auth', '--cloud', '--portal-image', '--trusted-proxies', '--reviewer-login'], bool: ['--plan-only', '--yes', '--json', '--unsigned-definition'] },
  upgrade: { value: ['--url', '--to', '--auth', '--definition', '--cloud', '--portal-image', '--trusted-proxies', '--reviewer-login'], bool: ['--plan-only', '--yes', '--json', '--unsigned-definition'] },
  status: { value: ['--url', '--auth', '--cloud'], bool: ['--verify', '--yes', '--json'] },
  approve: { value: ['--url', '--auth', '--cloud', '--list', '--told-by-person'], bool: ['--json'] },
};

export const USAGE = [
  'usage: factory fleet install  --url <factory> [--answers <file>] [--definition <file>] [--company <slug>]',
  '                              [--auth pkce|device] [--cloud aws|gcp] [--portal-image <repo>@sha256:<digest>] [--trusted-proxies <0-8>] [--reviewer-login <login>] [--plan-only] [--yes] [--json]',
  '       factory fleet upgrade  [--url <factory>] [--to <version>] [--auth pkce|device] [--cloud aws|gcp] [--portal-image <repo>@sha256:<digest>]',
  '                              [--trusted-proxies <0-8>] [--reviewer-login <login>]',
  '                              [--plan-only] [--yes] [--json]',
  '       factory fleet status   [--url <factory>] [--cloud aws|gcp] [--verify] [--yes] [--json]',
  '       factory fleet approve  [--url <factory>] [--auth pkce|device] [--cloud aws|gcp] [--json]   lists what is to approve, and writes nothing',
  '       factory fleet approve  [--url <factory>] --list <id> --told-by-person "<what the person said>" [--auth pkce|device] [--cloud aws|gcp] [--json]',
].join('\n');

const camel = (f: string) => f.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function parseFleetArgs(argv: string[]): FleetArgs {
  const [command, ...rest] = argv;
  if (command !== 'install' && command !== 'upgrade' && command !== 'status' && command !== 'approve') {
    throw new UsageError(command ? `unknown fleet command ${command}` : 'a fleet command is required');
  }
  const spec = FLAGS[command];
  const out: FleetArgs = { command, planOnly: false, yes: false, json: false, verify: false, unsignedDefinition: false };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    const next = () => {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (spec.value.includes(a)) (out as unknown as Record<string, unknown>)[camel(a)] = next();
    else if (spec.bool.includes(a)) (out as unknown as Record<string, unknown>)[camel(a)] = true;
    else throw new UsageError(`unknown option ${a} for fleet ${command}`);
  }
  if (out.cloud !== undefined && out.cloud !== 'aws' && out.cloud !== 'gcp') throw new UsageError('--cloud is aws or gcp');
  if (out.auth !== undefined && out.auth !== 'pkce' && out.auth !== 'device') throw new UsageError('--auth is pkce or device');
  if (out.trustedProxies !== undefined && !/^[0-8]$/.test(out.trustedProxies)) throw new UsageError('--trusted-proxies is a whole number from 0 to 8: how many proxies are in front of the factory');
  if ((out.list === undefined) !== (out.toldByPerson === undefined)) throw new UsageError('--list and --told-by-person go together: the list a person read, and what they said to it');
  return out;
}
