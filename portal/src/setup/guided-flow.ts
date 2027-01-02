// What the setup screens need from Flo's factory runs (docs/guided-setup.md, "Every setup screen shows the next step"):
// how far a run is, and a run that ends without an answer says so.

import { resultTexts } from '../intake/archie-result.ts';
import { isHidden, keptText } from '../secrets/kept.ts';
import type { FlowRunRecord, Product } from '../registry/product.ts';
import { FactoryClient } from './factory-client.ts';
import { FactoryFlowRunner, FLO_OUT_OF_STEPS, type FactoryFlowOptions } from './factory-flow.ts';
import type { FlowRunAuthorization, StartFlowRunInput } from './flow-run.ts';

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
/** What Flo said in words when her result holds no onboarding answer; '' when the factory kept only its own summary. */
function wordsOf(result: string | undefined): string {
  let text = (result ?? '').trim();
  if (text.startsWith('{')) {
    try { text = resultTexts(JSON.parse(text)).join('\n').trim(); } catch { text = ''; }
  }
  if (!text || /^handled \d+ turn\(s\)$/.test(text) || /"repoName"|"sdlcYaml"/.test(text)) return '';
  text = text.replace(/\s+/g, ' ');
  return text.length > 400 ? text.slice(0, 400) + '…' : text;
}
/** How far an onboarding run is, from the stages the factory records. */
export function onboardingStage(run: Record<string, unknown>): string {
  const s = rec(run.stages);
  if (s.firstModelCall) return 'Flo is working on the repo and sdlc.yaml.';
  if (s.workerStarted || s.containerStarted) return 'Flo has started and is getting ready.';
  if (run.state === 'STARTING') return 'The factory is starting Flo.';
  return '';
}

export class GuidedFlowRunner extends FactoryFlowRunner {
  private readonly opts: FactoryFlowOptions;
  private readonly reader: FactoryClient;

  constructor(opts: FactoryFlowOptions) {
    super(opts);
    this.reader = new FactoryClient(opts);
    this.opts = opts;
  }

  override async start(input: StartFlowRunInput): Promise<FlowRunRecord> {
    const run = await super.start(input);
    const told = await this.explain(run, input.authorization, input.product);
    if (told !== run) await this.opts.registry.recordFlowRun(input.product.productId, told);
    return told;
  }

  override async refreshRun(record: FlowRunRecord, auth: FlowRunAuthorization, product?: Product): Promise<FlowRunRecord> {
    const next = await super.refreshRun(record, auth, product);
    if (!product || product.kind !== 'new' || !next.onboarding?.planned) return next;
    if (next.state === 'running' && next.runId) {
      const run = await this.factoryRun(next.runId, auth);
      const stage = run && !String(run.state ?? '').startsWith('BLOCKED') ? onboardingStage(run) : '';
      if (!stage) return next;
      const progress = `${stage} (run ${next.runId})`;
      return progress === next.progress ? next : { ...next, progress };
    }
    if (next === record) return next;
    const told = await this.explain(next, auth, product);
    // A run the factory failed keeps its reason in result.error.
    if (told.state === 'failed' && told.runId && /^[A-Z_]+$/.test(told.failure ?? '')) {
      const said = rec((await this.factoryRun(told.runId, auth))?.result).error;
      if (typeof said === 'string' && said) {
        return { ...told, failure: keptText(said, 500, 'The reason the factory gave') };
      }
    }
    return told;
  }

  private async factoryRun(id: string, auth: FlowRunAuthorization): Promise<Record<string, unknown> | null> {
    try {
      const grant = this.reader.readerGrant(auth);
      if (!grant) return null;
      const res = await this.reader.read(auth.sessionId, grant, `/api/v1/runs/${encodeURIComponent(id)}`);
      return res?.status === 200 ? rec(res.body) : null;
    } catch {
      return null;
    }
  }

  private async explain(run: FlowRunRecord, auth: FlowRunAuthorization, p: Product): Promise<FlowRunRecord> {
    const o = run.onboarding;
    const planned = o?.planned;
    if (!o || !planned || !run.runId) return run;
    const got = o.report;
    if (run.state !== 'failed' || !got) return run;
    if (Object.keys(got).length) return run;
    const ended = run.failure === FLO_OUT_OF_STEPS ? run.failure.replace(/\.$/, '') : `Flo's run ${run.runId} ended without an answer`;
    const words = run.failure === FLO_OUT_OF_STEPS ? '' : wordsOf(run.result);
    return {
      ...run,
      failure: words
        ? `Flo's run ${run.runId} ended without an onboarding answer the portal can read, so nothing was recorded for ${p.name}. ${isHidden(words) ? words : `She said: "${words}"`} Put that right and start Flo again; each step is safe to repeat.`
        : `${ended}, so the portal cannot tell whether she set up ${planned.repo} and its sdlc.yaml for ${p.name}. Nothing was recorded. Start Flo again; each step is safe to repeat. If it happens again, give this run id to a factory admin.`,
      onboarding: { ...o, report: { noAnswer: true } },
    };
  }
}
