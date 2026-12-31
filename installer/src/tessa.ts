// Install Tessa through the factory API. Leaves her model unset while qa.model_tier is open.

import { TESSA_DEFINITION } from './tessa-definition.ts';
import { authzCheck, readAgent, whoami, type FactoryTransport } from './tessa-factory.ts';

export interface InstallPlan {
  agent: typeof TESSA_DEFINITION.identity;
  create: boolean;
  skills: typeof TESSA_DEFINITION.skills;
  modelTier: null;
  secretRefs: typeof TESSA_DEFINITION.secretRefs;
}

export interface InstallResult {
  plan: InstallPlan;
  agent: Record<string, unknown>;
  skills: Array<{ id: string; version: string }>;
  models: { tier: string | null; model: string | null };
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

export async function planTessaInstall(t: FactoryTransport): Promise<InstallPlan> {
  await whoami(t);
  for (const privilege of ['agents.create', 'policy.set', 'agents.wake', 'models.read']) {
    if (!await authzCheck(t, privilege)) throw new Error(`missing privilege ${privilege}`);
  }
  const existing = await readAgent(t, TESSA_DEFINITION.identity);
  return {
    agent: TESSA_DEFINITION.identity,
    create: !existing,
    skills: TESSA_DEFINITION.skills,
    modelTier: null,
    secretRefs: TESSA_DEFINITION.secretRefs,
  };
}

export async function applyTessaInstall(t: FactoryTransport): Promise<InstallResult> {
  const plan = await planTessaInstall(t);
  const created = await t.request('POST', '/api/v1/registry/agents', {
    id: TESSA_DEFINITION.identity,
    name: TESSA_DEFINITION.name,
    soul: TESSA_DEFINITION.soul,
  });
  if (created.status !== 200 && created.status !== 201) {
    throw new Error(`could not admit Tessa (HTTP ${created.status})`);
  }
  const skills = await t.request('PUT', `/api/v1/agents/${TESSA_DEFINITION.identity}/skills`, {
    skills: TESSA_DEFINITION.skills,
  });
  if (skills.status !== 200) throw new Error(`could not adopt Tessa skills (HTTP ${skills.status})`);
  // The factory takes the whole policy, so what others added to it (a product's repositories, CI jobs) goes back as read.
  const policyPath = `/api/v1/agents/${TESSA_DEFINITION.identity}/policy`;
  const now = await t.request('GET', `${policyPath}?include=revision`);
  if (now.status !== 200) throw new Error(`could not read Tessa's policy (HTTP ${now.status})`);
  const policy = await t.request('PUT', policyPath, {
    ...rec(now.body),
    routes: TESSA_DEFINITION.routes,
    github: TESSA_DEFINITION.github.required,
    modelTier: null,
  });
  if (policy.status !== 200) throw new Error(`could not set Tessa policy (HTTP ${policy.status})`);
  const models = await t.request('GET', `/api/v1/agents/${TESSA_DEFINITION.identity}/models`);
  const modelBody = rec(models.body);
  if (modelBody.tier != null || modelBody.model != null) {
    throw new Error('installer assigned a model while qa.model_tier is unset');
  }
  const agent = await readAgent(t, TESSA_DEFINITION.identity);
  if (!agent) throw new Error('Tessa was not present after install');
  return {
    plan,
    agent,
    skills: TESSA_DEFINITION.skills.map((s) => ({ id: s.id, version: s.version })),
    models: { tier: null, model: null },
  };
}

export async function wakeTessa(t: FactoryTransport, payload: unknown): Promise<unknown> {
  const r = await t.request('POST', `/api/v1/agents/${TESSA_DEFINITION.identity}/wake`, payload);
  if (r.status !== 200) throw new Error(`could not wake Tessa (HTTP ${r.status})`);
  return r.body;
}
