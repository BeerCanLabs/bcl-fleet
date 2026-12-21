import { readLive, type FactoryTransport } from './factory.ts';
import { agentId, selectedRoles } from './plan.ts';
import type { Answers, FleetDefinition, InstallRecord, LiveState } from './types.ts';
import { type AppPermissionCheck, checkAppPermissions } from './app-permissions.ts';

export interface StatusReport {
  factory: string;
  company: string;
  definitionVersion: string;
  agents: Array<{ id: string; role: string; present: boolean; model?: string; skills: Array<{ id: string; version: string }> }>;
  apps: Array<{ id: string; installedRepos: string[] }>;
  secrets: Array<{ id: string; names: string[] }>;
  helpers: string[];
  healthy: boolean;
  /** Each fleet agent's GitHub App permissions compared with its minimum (GA gap 4). */
  appPermissions?: AppPermissionCheck[];
}

export async function statusFleet(opts: {
  transport: FactoryTransport;
  definition: FleetDefinition;
  record: InstallRecord;
}): Promise<StatusReport> {
  const { definition, record, transport } = opts;
  const answers: Answers = record.answers;
  const roles = selectedRoles(definition, answers);
  const ids = roles.map((r) => agentId(record.company, r.role));
  const { live } = await readLive(transport, ids);
  return { ...reportFromLive(record, definition, live), appPermissions: checkAppPermissions(definition, record.company, live) };
}

export function reportFromLive(record: InstallRecord, definition: FleetDefinition, live: LiveState): StatusReport {
  const roles = selectedRoles(definition, record.answers);
  const agents = roles.map((r) => {
    const id = agentId(record.company, r.role);
    const a = live.agents[id];
    return {
      id, role: r.role, present: Boolean(a),
      model: a?.models?.currentModel ?? (typeof a?.policy.currentModel === 'string' ? a.policy.currentModel : undefined),
      skills: a?.skills ?? [],
    };
  });
  const apps = roles.filter((r) => r.github).map((r) => {
    const id = agentId(record.company, r.role);
    return { id, installedRepos: live.apps[id]?.installedRepos ?? [] };
  });
  const secrets = roles.map((r) => {
    const id = agentId(record.company, r.role);
    return { id, names: live.secrets[id] ?? [] };
  });
  return {
    factory: record.factory,
    company: record.company,
    definitionVersion: record.definitionVersion,
    agents,
    apps,
    secrets,
    helpers: live.helpers,
    healthy: agents.every((a) => a.present),
  };
}

export function renderStatus(report: StatusReport): string {
  const lines = [
    `Fleet status  ${report.company} @ ${report.factory}  definition ${report.definitionVersion}`,
    '',
    'Agents:',
  ];
  for (const a of report.agents) lines.push(`  ${a.present ? 'ok' : 'missing'}  ${a.id}  model ${a.model ?? '(none)'}  skills ${a.skills.map((s) => `${s.id}@${s.version}`).join(', ') || '(none)'}`);
  lines.push('', 'GitHub Apps:');
  for (const a of report.apps) lines.push(`  ${a.id}  ${a.installedRepos.join(', ') || '(not installed)'}`);
  lines.push('', 'Keymaster references:');
  for (const s of report.secrets) lines.push(`  ${s.id}  ${s.names.join(', ') || '(none)'}`);
  lines.push('', report.healthy ? 'Healthy.' : 'Not healthy: a required agent is missing.');
  return `${lines.join('\n')}\n`;
}
