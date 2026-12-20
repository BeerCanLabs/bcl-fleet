// Flow wakes the UX Designer (process/ux-designer-live.md). Off when fleet.uxDesigner is unset.

import { randomUUID } from 'node:crypto';
import type { ProductConfig } from '../config/schema.ts';
import { uxDesignerEnabled } from '../config/schema.ts';
import { UxDesignerAgent, type AgentMessage, type UxDesignerWake } from './agent.ts';
import { uxDesignerRights, type UxDesignerRights } from './permissions.ts';

export interface FlowWakeResult {
  woke: boolean;
  skipped: string | null;
  started: boolean;
  skill: string | null;
  model: string | null;
  rights: UxDesignerRights | null;
  reply: AgentMessage | null;
}

export interface FlowWakeInput {
  config: ProductConfig;
  message?: string;
  action?: UxDesignerWake['action'];
  root?: string;
  id?: string;
  at?: string;
}

/** Flow wakes the UX Designer only when fleet.uxDesigner is set. The agent starts, loads its skill, and replies. */
export function flowWakeUxDesigner(input: FlowWakeInput): FlowWakeResult {
  if (!uxDesignerEnabled(input.config)) {
    return { woke: false, skipped: 'role_disabled', started: false, skill: null, model: null, rights: null, reply: null };
  }
  const agent = new UxDesignerAgent(input.config, input.root);
  const started = agent.start();
  const wake: UxDesignerWake = {
    type: 'ux-designer-wake',
    id: input.id ?? randomUUID(),
    at: input.at ?? new Date().toISOString(),
    message: input.message,
    action: input.action ?? 'ready',
  };
  const reply = agent.handle(wake);
  return {
    woke: true,
    skipped: null,
    started: agent.isStarted,
    skill: started.skill.id,
    model: started.model,
    rights: started.rights,
    reply,
  };
}

export function liveDemo(config: ProductConfig, root?: string) {
  const wake = flowWakeUxDesigner({ config, message: 'Are you live?', root });
  const merge = wake.woke ? flowWakeUxDesigner({ config, action: 'merge', root }) : null;
  const deploy = wake.woke ? flowWakeUxDesigner({ config, action: 'deploy', root }) : null;
  return {
    wake,
    merge_attempt: merge?.reply ?? null,
    deploy_attempt: deploy?.reply ?? null,
    permissions: wake.woke ? uxDesignerRights() : null,
  };
}
