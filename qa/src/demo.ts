// Demo: Tessa deployed and gating a story.
// Starts a factory double, installs Tessa through the installer, runs both kinds of checks,
// and lets Flo gate on her qa-result. Never talks to a live factory.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPreview } from './preview.ts';
import { flowQaStory } from './flow.ts';
import { startFactoryDouble } from '../../installer/src/double.ts';
import { applyTessaInstall, wakeTessa } from '../../installer/src/tessa.ts';
import { httpTransport } from '../../installer/src/factory.ts';

const sha = 'dddddddddddddddddddddddddddddddddddddddd';
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const passStory = readFileSync(new URL('../fixtures/story-gating.md', import.meta.url), 'utf8');
const failStory = readFileSync(new URL('../fixtures/story-gating-fail.md', import.meta.url), 'utf8');
const previewDir = fileURLToPath(new URL('../fixtures/preview', import.meta.url));
const failDir = fileURLToPath(new URL('../fixtures/preview-fail', import.meta.url));

export async function runDemo(outDir: string, opts: { load_defaults?: unknown } = {}) {
  mkdirSync(outDir, { recursive: true });
  const preview = await startPreview(previewDir);
  const broken = await startPreview(failDir);
  const factory = await startFactoryDouble({
    onWake: async (_agent, payload) => {
      const body = payload as { event?: string; storyMarkdown?: string; target_url?: string; artifact_dir?: string; story?: number };
      if (body.event === 'fleet-verify') return { status: 'done', agent: 'tessa', summary: 'Tessa is awake' };
      if (body.event !== 'qa-requested') return { status: 'refused', reason: 'Tessa only runs on qa-requested' };
      return flowQaStory({
        repo: 'BeerCanLabs/bcl-fleet',
        pr: 21,
        head_sha: sha,
        story: body.story ?? 21,
        storyMarkdown: body.storyMarkdown ?? passStory,
        target_url: body.target_url ?? preview.url,
        target_kind: 'preview',
        allowed_hosts: ['127.0.0.1'],
        allow_private_network: true,
        load_defaults: opts.load_defaults,
        artifact_dir: body.artifact_dir ?? join(outDir, 'wake'),
        check_timeout_seconds: 8,
        run_timeout_seconds: 40,
      });
    },
  });

  try {
    const transport = httpTransport(factory.url, factory.token);
    const installed = await applyTessaInstall(transport);
    const verify = await wakeTessa(transport, { event: 'fleet-verify' });

    const pass = await wakeTessa(transport, {
      event: 'qa-requested',
      story: 21,
      storyMarkdown: passStory,
      target_url: preview.url,
      artifact_dir: join(outDir, 'pass'),
    }) as { output: Awaited<ReturnType<typeof flowQaStory>> };

    const fail = await wakeTessa(transport, {
      event: 'qa-requested',
      story: 21,
      storyMarkdown: failStory,
      target_url: broken.url,
      artifact_dir: join(outDir, 'fail'),
    }) as { output: Awaited<ReturnType<typeof flowQaStory>> };

    const report = {
      installed: {
        agent: installed.agent.id ?? installed.agent,
        skills: installed.skills,
        models: installed.models,
      },
      verify,
      pass: {
        overall: pass.output.tessa.result.overall,
        decision: pass.output.decision,
        evidence_kinds: [...new Set(pass.output.tessa.result.criteria.flatMap((c) => c.evidence.map((e) => e.kind)))],
        criteria: pass.output.tessa.result.criteria.map((c) => ({ id: c.id, result: c.result })),
      },
      fail: {
        overall: fail.output.tessa.result.overall,
        decision: fail.output.decision,
        failing: fail.output.decision.failing_criteria?.map((c) => c.id) ?? [],
      },
      open_decisions: {
        relative_to_review: null,
        failure_counts_toward_send_back_limit: null,
        model_tier: null,
      },
    };
    writeFileSync(join(outDir, 'demo-report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(outDir, 'pass-qa-result.json'), JSON.stringify(pass.output.tessa.result, null, 2));
    writeFileSync(join(outDir, 'fail-qa-result.json'), JSON.stringify(fail.output.tessa.result, null, 2));
    return { report, preview, broken, factory, repoRoot };
  } finally {
    await preview.close();
    await broken.close();
    await factory.close();
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const out = process.argv[2] ?? join(repoRoot, 'qa-demo-artifacts');
  const { report } = await runDemo(out);
  console.log(JSON.stringify(report, null, 2));
  const ok = report.pass.decision.action === 'move-to-review'
    && report.fail.decision.action === 'send-back-to-cody'
    && report.installed.models.tier === null;
  process.exit(ok ? 0 : 1);
}
