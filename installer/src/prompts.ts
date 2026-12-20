import { createInterface } from 'node:readline/promises';
import { assertNoSecrets } from './secrets.ts';
import type { Answers, CatalogModel, FleetDefinition } from './types.ts';

export interface PromptIo {
  question(q: string): Promise<string>;
  write(text: string): void;
}

export function readlinePrompts(stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): PromptIo {
  const rl = createInterface({ input: stdin, output: stdout });
  return {
    question: (q) => rl.question(q),
    write: (t) => { stdout.write(t); },
  };
}

function splitList(raw: string): string[] {
  return raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
}

function defaultModel(roleTier: string, catalog: CatalogModel[]): string | undefined {
  const approved = catalog.filter((m) => m.approved !== false && !m.blocked);
  return (approved.find((m) => m.tier === roleTier) ?? approved[0])?.id;
}

/** Ask which agents, repos, GitHub App installs, catalog models and chat surfaces to use. */
export async function collectAnswers(opts: {
  definition: FleetDefinition;
  catalog: CatalogModel[];
  surfaces: string[];
  io: PromptIo;
  seed?: Partial<Answers>;
}): Promise<Answers> {
  const { definition, catalog, surfaces, io } = opts;
  const seed = opts.seed ?? {};

  const company = (seed.company ?? (await io.question('Company slug (agent id prefix): '))).trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(company)) throw new Error('company slug must be lowercase letters, digits and hyphens');

  const optional = definition.roles.filter((r) => !r.required);
  let agents = seed.agents;
  if (!agents) {
    const required = definition.roles.filter((r) => r.required).map((r) => r.role);
    io.write(`Required agents: ${required.join(', ')}\n`);
    const extra = optional.length
      ? splitList(await io.question(`Optional agents (${optional.map((r) => r.role).join(', ')}), comma-separated, empty for none: `))
      : [];
    agents = [...required, ...extra];
  }
  for (const role of definition.roles.filter((r) => r.required)) {
    if (!agents.includes(role.role)) throw new Error(`required agent missing: ${role.role}`);
  }
  for (const a of agents) {
    if (!definition.roles.some((r) => r.role === a)) throw new Error(`unknown agent: ${a}`);
  }

  const repos = seed.repos ?? splitList(await io.question('Target repos (owner/name, comma-separated): '));
  if (!repos.length) throw new Error('at least one target repo is required');
  for (const r of repos) if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new Error(`repo must be owner/name: ${r}`);

  const githubApps: Answers['githubApps'] = { ...(seed.githubApps ?? {}) };
  for (const role of definition.roles.filter((r) => agents.includes(r.role) && r.github)) {
    if (!githubApps[role.role]) {
      const raw = await io.question(`GitHub App installs for ${role.name} (repos, empty for all target repos): `);
      githubApps[role.role] = { installRepos: raw.trim() ? splitList(raw) : [...repos] };
    }
  }

  io.write('Factory model catalog:\n');
  for (const m of catalog) io.write(`  ${m.id}${m.tier ? ` (${m.tier})` : ''}\n`);
  const models: Record<string, string> = { ...(seed.models ?? {}) };
  for (const role of definition.roles.filter((r) => agents.includes(r.role))) {
    if (!models[role.role]) {
      const fallback = defaultModel(role.modelTier, catalog) ?? '';
      const picked = (await io.question(`Model for ${role.name} [${fallback}]: `)).trim() || fallback;
      if (!catalog.some((m) => m.id === picked)) throw new Error(`model ${picked} is not in the factory catalog`);
      models[role.role] = picked;
    }
  }

  io.write(`Chat surfaces available: ${surfaces.join(', ') || '(none)'}\n`);
  const chatSurfaces = seed.chatSurfaces ?? splitList(await io.question('Chat surfaces to enable (comma-separated, empty for none): '));
  for (const s of chatSurfaces) {
    if (surfaces.length && !surfaces.includes(s) && !definition.chatSurfaces.some((c) => c.id === s)) {
      throw new Error(`unknown chat surface: ${s}`);
    }
  }

  const answers: Answers = { company, agents, repos, githubApps, models, chatSurfaces };
  assertNoSecrets(answers);
  return answers;
}

export function parseAnswers(raw: unknown): Answers {
  assertNoSecrets(raw);
  if (!raw || typeof raw !== 'object') throw new Error('answers must be an object');
  const a = raw as Record<string, unknown>;
  const answers: Answers = {
    company: String(a.company ?? ''),
    agents: Array.isArray(a.agents) ? a.agents.map(String) : [],
    repos: Array.isArray(a.repos) ? a.repos.map(String) : [],
    githubApps: (a.githubApps && typeof a.githubApps === 'object' ? a.githubApps : {}) as Answers['githubApps'],
    models: (a.models && typeof a.models === 'object' ? a.models : {}) as Record<string, string>,
    chatSurfaces: Array.isArray(a.chatSurfaces) ? a.chatSurfaces.map(String) : [],
  };
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(answers.company)) throw new Error('answers.company is required');
  if (!answers.agents.length) throw new Error('answers.agents is required');
  if (!answers.repos.length) throw new Error('answers.repos is required');
  return answers;
}
