import { chatAvailable, chatNotYetText } from '../../access/factory-limits.ts';
import { createInterface } from 'node:readline/promises';
import { reviewerLoginIssue } from './reviewer-login.ts';
import { assertNoSecrets } from './secrets.ts';
import type { Answers, FleetDefinition } from './types.ts';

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

/**
 * Ask for the company slug, the target repos and the chat surfaces. The install asks nothing about models, budget or
 * GitHub Apps: guided setup in the Product Portal does (docs/ga.md, "What the install does, and what guided setup does").
 * Each agent's GitHub App is planned for the target repos.
 */
export async function collectAnswers(opts: {
  definition: FleetDefinition;
  surfaces: string[];
  io: PromptIo;
  seed?: Partial<Answers>;
}): Promise<Answers> {
  const { definition, surfaces, io } = opts;
  const seed = opts.seed ?? {};

  const company = (seed.company ?? (await io.question('Company slug (agent id prefix): '))).trim();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(company)) throw new Error('company slug must be lowercase letters, digits and hyphens');

  // The one install path always installs all six fleet agents.
  const agents = definition.roles.map((r) => r.role);
  io.write(`Fleet agents: ${definition.roles.map((r) => r.name).join(', ')}\n`);

  const repos = seed.repos ?? splitList(await io.question('Target repos (owner/name, comma-separated, empty if none yet): '));
  for (const r of repos) if (!/^[^/\s]+\/[^/\s]+$/.test(r)) throw new Error(`repo must be owner/name: ${r}`);

  const githubApps: Answers['githubApps'] = { ...(seed.githubApps ?? {}) };
  const models: Record<string, string> = { ...(seed.models ?? {}) };

  const offered = surfaces.filter(chatAvailable);
  const notYet = chatNotYetText(surfaces);
  io.write(`Chat surfaces available: ${offered.join(', ') || '(none)'}\n${notYet ? `${notYet}.\n` : ''}`);
  const chatSurfaces = seed.chatSurfaces ?? splitList(await io.question('Chat surfaces to enable (comma-separated, empty for none): '));
  for (const s of chatSurfaces) {
    if (!chatAvailable(s)) throw new Error(`${chatNotYetText([s])}. Leave it out`);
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
  if (a.reviewerLogin !== undefined && a.reviewerLogin !== '') {
    const issue = reviewerLoginIssue(String(a.reviewerLogin));
    if (issue) throw new Error(`answers.reviewerLogin: ${issue}`);
    answers.reviewerLogin = String(a.reviewerLogin);
  }
  return answers;
}
