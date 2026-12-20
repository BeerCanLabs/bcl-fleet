// factory fleet install | upgrade | status
// Apply goes through the factory API only. No cloud credentials and no Terraform.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseFleetArgs, USAGE, UsageError, type FleetArgs } from './args.ts';
import { applyFleet } from './apply.ts';
import { bearer, discoverAuth, signIn, type AuthDeps } from './auth.ts';
import { buildDefinition, gitCommit, loadDefinitionFile, loadPublishedDefinition } from './definition.ts';
import { checkAdmitAgents, factoryRelease, httpTransport, listChatSurfaces, listModels, readLive, type FactoryTransport } from './factory.ts';
import { agentId, planFleet, renderPlan, selectedRoles } from './plan.ts';
import { collectAnswers, parseAnswers, type PromptIo } from './prompts.ts';
import { redact } from './secrets.ts';
import { loadRecord, loadSavedDefinition, saveDefinition, saveRecord, saveSnapshot } from './store.ts';
import { renderStatus, statusFleet } from './status.ts';
import type { Answers, FleetDefinition, InstallRecord } from './types.ts';
import { EXIT } from './types.ts';
import { normalizeFactoryUrl } from './url.ts';
import { renderVerify, verifyFleet } from './verify.ts';

export interface CommandIo {
  stdout: { write(text: string): void; isTTY?: boolean };
  stderr: { write(text: string): void; isTTY?: boolean };
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

export interface CommandCtx {
  instance?: string;
  request?: FactoryTransport['request'];
  waitRun?: FactoryTransport['waitRun'];
  version?: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  confirm?: (q: string) => Promise<boolean>;
  prompts?: PromptIo;
  authTimeoutMs?: number;
  pollMs?: number;
}

function out(io: CommandIo, text: string) { io.stdout.write(redact(text)); }
function err(io: CommandIo, text: string) { io.stderr.write(redact(text)); }

async function resolveDefinition(o: FleetArgs, record: InstallRecord | null, factory: string, env?: NodeJS.ProcessEnv): Promise<FleetDefinition> {
  if (o.definition) return loadDefinitionFile(resolve(o.definition));
  if (record) {
    const saved = loadSavedDefinition(factory, record.definitionVersion, env);
    if (saved) return saved;
  }
  try { return loadPublishedDefinition(); } catch {
    return buildDefinition({ commit: gitCommit() });
  }
}

async function sessionTransport(factory: string, o: FleetArgs, io: CommandIo, ctx: CommandCtx): Promise<FactoryTransport> {
  if (ctx.request) return { request: ctx.request, waitRun: ctx.waitRun };
  const discovery = await discoverAuth(factory, { fetch: ctx.fetch, say: (t) => err(io, `${t}\n`) });
  err(io, `Factory auth: ${discovery.methods.join(', ')}\n`);
  const authDeps: AuthDeps = {
    fetch: ctx.fetch, openBrowser: ctx.openBrowser, say: (t) => err(io, `${t}\n`),
    env: ctx.env, timeoutMs: ctx.authTimeoutMs, pollMs: ctx.pollMs,
  };
  const session = await signIn(discovery, o.auth, authDeps);
  return httpTransport(factory, session.token, ctx.fetch ?? fetch);
}

async function answersFor(o: FleetArgs, definition: FleetDefinition, transport: FactoryTransport, io: CommandIo, ctx: CommandCtx, record: InstallRecord | null): Promise<Answers> {
  if (record && o.command !== 'install') {
    const answers = { ...record.answers };
    if (o.company) answers.company = o.company;
    return answers;
  }
  if (o.answers) return parseAnswers(JSON.parse(readFileSync(resolve(o.answers), 'utf8')));
  if (!ctx.prompts && !(io.stdin && io.stdout.isTTY)) throw new UsageError('pass --answers <file> when not running on a terminal');
  const catalog = await listModels(transport);
  const surfaces = await listChatSurfaces(transport, definition.chatSurfaces.map((s) => s.id));
  const prompts = ctx.prompts ?? {
    question: async () => { throw new UsageError('interactive questions need a terminal'); },
    write: (t: string) => out(io, t),
  };
  return collectAnswers({ definition, catalog, surfaces, io: prompts, seed: o.company ? { company: o.company } : undefined });
}

async function confirmApply(o: FleetArgs, io: CommandIo, ctx: CommandCtx, writes: number): Promise<boolean> {
  if (o.planOnly) return false;
  if (o.yes) return true;
  if (ctx.confirm) return ctx.confirm(`Apply this plan to the factory (${writes} write(s))?`);
  err(io, 'This changes the factory; add --yes to apply.\n');
  return false;
}

export async function runFleet(argv: string[], io: CommandIo, ctx: CommandCtx = {}): Promise<number> {
  let o: FleetArgs;
  try { o = parseFleetArgs(argv); } catch (e) {
    err(io, `${e instanceof Error ? e.message : e}\n${USAGE}\n`);
    return EXIT.usage;
  }
  try {
    const factory = normalizeFactoryUrl(o.url ?? ctx.instance ?? '');
    if (o.command === 'status') return await statusCmd(o, factory, io, ctx);
    return await installOrUpgrade(o, factory, io, ctx);
  } catch (e) {
    err(io, `fleet ${o.command}: ${e instanceof Error ? e.message : e}\n`);
    return e instanceof UsageError ? EXIT.usage : EXIT.error;
  }
}

async function installOrUpgrade(o: FleetArgs, factory: string, io: CommandIo, ctx: CommandCtx): Promise<number> {
  const record = loadRecord(factory, ctx.env);
  if (o.command === 'install' && record) throw new UsageError('a fleet is already installed on this factory: run factory fleet upgrade');
  if (o.command === 'upgrade' && !record) throw new UsageError('no fleet is installed on this factory: run factory fleet install');

  const transport = await sessionTransport(factory, o, io, ctx);
  const admit = await checkAdmitAgents(transport);
  if (!admit.allowed) {
    err(io, `You (${admit.actor}) may not admit agents. Missing: ${admit.missing.join(', ')}\nNothing was written.\n`);
    return EXIT.error;
  }
  err(io, `Signed in as ${admit.actor}; admit-agents check passed.\n`);

  const definition = await resolveDefinition(o, record, factory, ctx.env);
  const answers = await answersFor(o, definition, transport, io, ctx, record);
  const ids = selectedRoles(definition, answers).map((r) => agentId(answers.company, r.role));
  const { live, catalog } = await readLive(transport, ids);
  const plan = planFleet({
    definition, answers, catalog, live, lastApplied: record?.lastApplied, factory, actor: admit.actor,
  });
  const report: Record<string, unknown> = { command: o.command, plan };
  if (!o.json) out(io, renderPlan(plan));
  if (o.planOnly) {
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return plan.summary.blocked ? EXIT.check : EXIT.ok;
  }
  if (plan.summary.blocked) {
    err(io, 'The plan has a failing check; nothing was written.\n');
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.check;
  }
  if (!(await confirmApply(o, io, ctx, plan.writes.length))) {
    err(io, 'Nothing was written.\n');
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.error;
  }

  saveSnapshot(factory, { id: `before-${Date.now()}`, live }, ctx.env);
  const applied = await applyFleet({ plan, transport, lastApplied: record?.lastApplied });
  report.apply = applied;
  if (!o.json) out(io, `\nApply: ${applied.status}${applied.reason ? ` (${applied.reason})` : ''}\n`);
  if (applied.status === 'failed' || applied.status === 'refused') {
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.error;
  }

  const next: InstallRecord = {
    company: answers.company, factory, answers, definitionVersion: definition.version, lastApplied: applied.record,
  };
  saveRecord(factory, next, ctx.env);
  saveDefinition(factory, definition, ctx.env);

  if (applied.humanSteps.length) {
    if (!o.json) out(io, `\nParked on ${applied.humanSteps.length} approval(s). Re-run factory fleet upgrade after they are done, then factory fleet status --verify.\n`);
    if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
    return EXIT.parked;
  }

  const verify = await verifyFleet({ transport, definition, answers });
  report.verify = verify;
  if (!o.json) out(io, renderVerify(verify));
  if (o.json) out(io, `${JSON.stringify(report, null, 2)}\n`);
  return verify.status === 'passed' ? EXIT.ok : EXIT.verify;
}

async function statusCmd(o: FleetArgs, factory: string, io: CommandIo, ctx: CommandCtx): Promise<number> {
  const record = loadRecord(factory, ctx.env);
  if (!record) throw new UsageError('no fleet is installed on this factory: run factory fleet install');
  const transport = await sessionTransport(factory, o, io, ctx);
  const admit = await checkAdmitAgents(transport);
  if (!admit.actor) throw new Error('not signed in');
  const definition = await resolveDefinition(o, record, factory, ctx.env);
  const report = await statusFleet({ transport, definition, record });
  const payload: Record<string, unknown> = { command: 'status', status: report, factoryRelease: await factoryRelease(transport) };
  if (!o.json) out(io, renderStatus(report));
  let code: number = report.healthy ? EXIT.ok : EXIT.check;
  if (o.verify) {
    if (!o.yes && ctx.confirm && !(await ctx.confirm('Verification wakes every agent and opens a smoke PR. Continue?'))) {
      err(io, 'Verification not run.\n');
      return EXIT.error;
    }
    if (!o.yes && !ctx.confirm) {
      err(io, 'Verification wakes agents; add --yes.\n');
      return EXIT.error;
    }
    const verify = await verifyFleet({ transport, definition, answers: record.answers });
    payload.verify = verify;
    if (!o.json) out(io, renderVerify(verify));
    if (verify.status !== 'passed') code = EXIT.verify;
  }
  if (o.json) out(io, `${JSON.stringify(payload, null, 2)}\n`);
  return code;
}

/** Factory CLI command-module entry: run(argv, io, ctx). */
export async function run(argv: string[], io: CommandIo, ctx: CommandCtx): Promise<number> {
  return runFleet(argv, io, ctx);
}

export { bearer };
