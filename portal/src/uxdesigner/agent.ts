// UX Designer agent runtime for the live demo (process/ux-designer-live.md).
// Starts, loads skills/ux-designer, and replies. Never merges or deploys. Model stays as configured (null until chosen).

import type { ProductConfig, UxDesignerConfig } from '../config/schema.ts';
import { uxDesignerEnabled } from '../config/schema.ts';
import { assertNoSecrets } from '../secrets/detect.ts';
import { loadUxDesignerSkill, type LoadedUxDesignerSkill } from './skill.ts';
import { mergeOrDeployBlocked, uxDesignerRights, type UxDesignerRights } from './permissions.ts';

export type AgentStatus = 'done' | 'waiting' | 'failed' | 'refused';

export interface AgentMessage {
  agent: 'uxDesigner';
  status: AgentStatus;
  summary: string;
  reason?: string;
  outputs?: Record<string, unknown>;
}

export interface UxDesignerWake {
  type: 'ux-designer-wake';
  id: string;
  at: string;
  message?: string;
  action?: 'ready' | 'merge' | 'deploy';
}

export interface StartedUxDesigner {
  identity: 'uxDesigner';
  name: string;
  model: string | null;
  skill: LoadedUxDesignerSkill;
  rights: UxDesignerRights;
}

function configOf(c: ProductConfig): UxDesignerConfig {
  const u = c.fleet.uxDesigner;
  if (!u) throw Object.assign(new Error('role_disabled: fleet.uxDesigner is unset; the role is off'), { code: 'role_disabled' });
  return u;
}

export class UxDesignerAgent {
  private started: StartedUxDesigner | null = null;
  private readonly config: ProductConfig;
  private readonly root: string | undefined;

  constructor(config: ProductConfig, root?: string) {
    this.config = config;
    this.root = root;
  }

  get isStarted(): boolean {
    return this.started !== null;
  }

  get snapshot(): StartedUxDesigner | null {
    return this.started;
  }

  /** Start the agent and load its skill. Fails closed when the role is off. */
  start(): StartedUxDesigner {
    if (!uxDesignerEnabled(this.config)) {
      throw Object.assign(new Error('role_disabled: fleet.uxDesigner is unset; the role is off'), { code: 'role_disabled' });
    }
    const cfg = configOf(this.config);
    const skill = loadUxDesignerSkill(this.root);
    const rights = uxDesignerRights();
    if (!mergeOrDeployBlocked(rights) || !skill.neverMerge || !skill.neverDeploy) {
      throw new Error('UX Designer must not have merge or deploy rights');
    }
    this.started = {
      identity: 'uxDesigner',
      name: cfg.name,
      model: cfg.model,
      skill,
      rights,
    };
    return this.started;
  }

  handle(wake: UxDesignerWake): AgentMessage {
    assertNoSecrets(wake);
    if (!this.started) this.start();
    const live = this.started!;
    const action = wake.action ?? 'ready';

    if (action === 'merge') {
      return this.refuse('merge_refused', 'The UX Designer cannot merge a pull request.');
    }
    if (action === 'deploy') {
      return this.refuse('deploy_refused', 'The UX Designer cannot deploy.');
    }

    const modelNote = live.model ? `model ${live.model}` : 'model unset';
    const summary = `${live.name} is live. Loaded skill ${live.skill.id}. Cannot merge or deploy. ${modelNote}.`;
    const message: AgentMessage = {
      agent: 'uxDesigner',
      status: 'done',
      summary,
      outputs: {
        started: true,
        skill: live.skill.id,
        skill_version: live.skill.version,
        model: live.model,
        permissions: live.rights.permissions,
        can_merge: live.rights.can_merge,
        can_deploy: live.rights.can_deploy,
        reply: wake.message?.trim() || 'UX Designer is live.',
      },
    };
    assertNoSecrets(message);
    return message;
  }

  private refuse(reason: string, summary: string): AgentMessage {
    const live = this.started!;
    return {
      agent: 'uxDesigner',
      status: 'refused',
      summary,
      reason,
      outputs: {
        skill: live.skill.id,
        model: live.model,
        permissions: live.rights.permissions,
        can_merge: live.rights.can_merge,
        can_deploy: live.rights.can_deploy,
      },
    };
  }
}
