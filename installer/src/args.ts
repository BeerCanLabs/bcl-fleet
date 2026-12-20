export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface FleetArgs {
  command: 'install' | 'upgrade' | 'status';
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
}

const FLAGS: Record<FleetArgs['command'], { value: string[]; bool: string[] }> = {
  install: { value: ['--url', '--answers', '--definition', '--company', '--auth'], bool: ['--plan-only', '--yes', '--json', '--unsigned-definition'] },
  upgrade: { value: ['--url', '--to', '--auth', '--definition'], bool: ['--plan-only', '--yes', '--json', '--unsigned-definition'] },
  status: { value: ['--url', '--auth'], bool: ['--verify', '--yes', '--json'] },
};

export const USAGE = [
  'usage: factory fleet install  --url <factory> [--answers <file>] [--definition <file>] [--company <slug>]',
  '                              [--auth pkce|device] [--plan-only] [--yes] [--json]',
  '       factory fleet upgrade  [--url <factory>] [--to <version>] [--auth pkce|device] [--plan-only] [--yes] [--json]',
  '       factory fleet status   [--url <factory>] [--verify] [--yes] [--json]',
].join('\n');

const camel = (f: string) => f.slice(2).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export function parseFleetArgs(argv: string[]): FleetArgs {
  const [command, ...rest] = argv;
  if (command !== 'install' && command !== 'upgrade' && command !== 'status') {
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
  if (out.auth !== undefined && out.auth !== 'pkce' && out.auth !== 'device') throw new UsageError('--auth is pkce or device');
  return out;
}
