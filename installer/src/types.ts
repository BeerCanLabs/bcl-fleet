import type { ActionGap } from '../../access/action-grants.ts';

export type ModelTier = 'economy' | 'standard' | 'premium';
export type GitHubLevel = 'read' | 'write';

export interface SecretRef {
  name: string;
  purpose: string;
}

/** One call an agent may make to an add-on, in the shape the factory's policy takes. `{name}` in a path is one segment. */
export interface AddonAction { method: string; path: string; hold: boolean }
export type AddonCallSupport = 'supported' | 'unsupported' | 'unknown';

export interface FleetRole {
  role: string;
  identity: string;
  name: string;
  required: boolean;
  kind: 'config-only';
  soul: string;
  /** `addon`: the skill declares calls to that add-on, so only a factory that supports them takes it. */
  skills: Array<{ id: string; version: string; addon?: string }>;
  routes: string[];
  wakeAgents: string[];
  subagents: string[];
  env: string[];
  modelTier: ModelTier;
  github: { required: Record<string, GitHubLevel>; optional: Record<string, GitHubLevel> } | null;
  secretRefs: SecretRef[];
  /** A webhook that starts the agent, in the factory's own shape. `secretRef` names its signing secret and is never it. */
  triggers?: Array<{ type: 'webhook'; secretRef: string }>;
  /** Exactly what the agent may call in each add-on, from the skills that declare it. */
  addons?: Record<string, { actions: AddonAction[] }>;
}

export interface FleetHelper {
  id: string;
  name: string;
  /** The helper prompt the factory registers (`prompt` in the factory helper contract). */
  prompt: string;
  description?: string;
  egress?: unknown;
}

export interface ChatSurface {
  id: string;
  route: string;
  secretRefs: SecretRef[];
}

export interface FleetDefinition {
  schema: 1;
  version: string;
  bclFleetCommit: string;
  roles: FleetRole[];
  helpers: FleetHelper[];
  repoListRoles: string[];
  chatSurfaces: ChatSurface[];
  defaults: Record<string, string | number | boolean>;
  compat: { min_factory_release: string; min_cli_version: string };
}

export interface Answers {
  company: string;
  agents: string[];
  repos: string[];
  githubApps: Record<string, { installRepos: string[] }>;
  /** Kept so answers and install records written by earlier installs still read. The install no longer uses it: models are chosen in guided setup. */
  models: Record<string, string>;
  chatSurfaces: string[];
  /** The reviewer's GitHub login, when the admin gave one; set on Flo as SDLC_REVIEWER_LOGIN. */
  reviewerLogin?: string;
}

export interface CatalogModel {
  id: string;
  tier?: ModelTier;
  approved?: boolean;
  blocked?: boolean;
  price?: { outputPerMTok?: number };
}

export interface LiveAgent {
  record: { id: string; name?: string; soul?: string };
  policy: Record<string, unknown>;
  models?: { currentModel?: string; models?: string[] };
  skills: Array<{ id: string; version: string }>;
  /** The HTTP status of a policy read that failed (not a 404), so the policy is not known. */
  policyUnread?: number;
  /**
   * What still waits for approval at each connected system, on a factory that refuses what nobody approved. Absent on a
   * factory without approved actions; a number is the HTTP status of a read that failed.
   */
  actionGaps?: ActionGap[] | number;
  /** The secrets the factory says the agent declares (requires, ungated, gated), when its record lists them. */
  declaredSecrets?: string[];
}

export interface LiveApp {
  installedRepos: string[];
  permissions: Record<string, string>;
  /**
   * Permissions of each installed owner (installation), when the factory reported them; an entry is undefined when
   * that installation's permissions were not reported. Absent when the answer reported no permissions at all.
   */
  installationPermissions?: Array<Record<string, string> | undefined>;
}

export interface LiveState {
  /** Whether the factory lets agents call add-ons; read before anything that needs it is written. */
  addonCalls?: AddonCallSupport;
  agents: Record<string, LiveAgent>;
  helpers: string[];
  /** What the factory holds for the fleet's own helpers, for those that were read. */
  helperRecords?: Record<string, FleetHelper>;
  /** The fleet's own helpers the factory lists but gave no text for. */
  helpersUnread?: string[];
  /** The ids of the connected systems an admin approved on the factory. Absent when the factory did not say. */
  systems?: string[];
  apps: Record<string, LiveApp>;
  secrets: Record<string, string[]>;
  /**
   * Agents whose GitHub App installations read was refused or failed, or answered 404 while the agent was not found,
   * with the reason (an HTTP status, or that the factory did not answer). Absent when every read was answered.
   */
  appReadsUnconfirmed?: Record<string, string>;
  /**
   * Of the agents in `appReadsUnconfirmed`, those whose installations read answered 404 while the factory answered
   * that the agent is not there. `install` and `upgrade` create such an agent, which then has no GitHub App yet.
   */
  appReadsAgentAbsent?: Record<string, true>;
  /**
   * Every credential name Keymaster lists for each agent, with its status, including declared ones not yet stored.
   * ok is false when the credentials read failed or was refused.
   */
  credentialsListed?: Record<string, { ok: boolean; entries: Array<{ name: string; status?: string }> }>;
}

export interface LastApplied {
  agents: Record<string, { routes?: string[]; wakeAgents?: string[]; subagents?: string[]; env?: Record<string, string>; model?: string; soul?: string }>;
  /** Content hash of each skill version (`id@version`) as the fleet first registered or adopted it. */
  skills?: Record<string, string>;
}

export interface PlanItem {
  op: 'create' | 'update' | 'keep' | 'needs' | 'skip';
  kind: string;
  id: string;
  summary: string;
  approver?: string;
  detail?: unknown;
}

export interface PlanCheck {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface PlanWrite {
  kind: 'agent-create' | 'policy' | 'helper-create' | 'helper-update' | 'skill-register' | 'skill-adopt' | 'name' | 'soul';
  id: string;
  role?: string;
  record?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  helper?: FleetHelper;
  skill?: { id: string; version: string };
  name?: string;
  soul?: string;
}

export interface FleetPlan {
  version: 1;
  company: string;
  factory: string;
  definition: { version: string; commit: string };
  actor: string;
  items: PlanItem[];
  checks: PlanCheck[];
  humanSteps: PlanItem[];
  secretRefs: Array<{ agentId: string; name: string; purpose: string; present: boolean }>;
  approvals: Array<{ kind: string; id: string; summary: string; approver: string }>;
  writes: PlanWrite[];
  nextApplied: LastApplied;
  summary: { creates: number; updates: number; humanSteps: number; blocked: boolean };
}

export interface InstallRecord {
  company: string;
  factory: string;
  answers: Answers;
  definitionVersion: string;
  lastApplied: LastApplied;
  /** Set while the first install has not finished; a re-run finishes it. */
  incomplete?: boolean;
  /** The install used a definition given with --definition, which upgrades keep using. */
  customDefinition?: boolean;
}

export const EXIT = { ok: 0, error: 1, usage: 2, check: 3, parked: 4, verify: 5 } as const;
