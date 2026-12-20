// Local Flow loop: ask Tessa to QA a story PR, then gate on her qa-result.

import { pathToFileURL } from 'node:url';
import { runTessa, type TessaRunInput, type TessaRunOutput } from './tessa.ts';

export interface FlowGateDecision {
  action: 'move-to-review' | 'send-back-to-cody' | 'hold';
  story?: number;
  repo?: string;
  pr?: number;
  head_sha?: string;
  failing_criteria?: Array<{ id: string; criterion: string }>;
  counts_toward_send_back_limit?: boolean | null;
  reason?: string;
  errors?: string[];
}

interface GateModule {
  gateQaResult: (input: { result: unknown; current_head_sha?: string }) => FlowGateDecision;
}

export interface FlowQaOutcome {
  event: 'qa-requested';
  tessa: TessaRunOutput;
  decision: FlowGateDecision;
}

export async function flowQaStory(input: TessaRunInput): Promise<FlowQaOutcome> {
  const tessa = await runTessa(input);
  const gate = await import(new URL('../../portal/src/qa/gate.ts', import.meta.url).href) as GateModule;
  const decision = gate.gateQaResult({ result: tessa.result, current_head_sha: input.head_sha });
  return { event: 'qa-requested', tessa, decision };
}

export function flowModuleUrl(): string {
  return pathToFileURL(new URL('./flow.ts', import.meta.url).pathname).href;
}
