// Tessa's combined QA run: derive cases from a Ready story, run browser and load checks,
// and return one contract qa-result. She never merges, deploys, or edits the code under test.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assembleQaResult, renderCombinedComment, storyNumber, type LoadSuiteSummary, type QaResult } from './assemble.ts';
import { parseStory } from './story.ts';
import { runBrowserChecks } from './runner.ts';
import { checkTarget } from './allowlist.ts';
import { resolveHost } from './network.ts';
import { DEFAULT_CHECK_TIMEOUT_SECONDS, DEFAULT_RUN_TIMEOUT_SECONDS, type QaBrowserResult, type TargetKind } from './types.ts';
import { assertNoSecrets } from './secrets.ts';

export interface TessaRunInput {
  repo: string;
  pr: number;
  head_sha: string;
  story: number;
  storyMarkdown: string;
  target_url: string;
  load_url?: string;
  target_kind: TargetKind;
  allowed_hosts: string[];
  allow_private_network?: boolean;
  production?: boolean;
  /** Load profiles for the three load checks; unset uses the product's defaults (portal/src/qa-load/defaults.ts). */
  load_defaults?: unknown;
  artifact_dir: string;
  check_timeout_seconds?: number;
  run_timeout_seconds?: number;
}

export interface TessaRunOutput {
  result: QaResult;
  comment: string;
  browser: QaBrowserResult;
  load: LoadSuiteSummary;
}

interface LoadModule {
  runSuite: (opts: {
    target_url: string;
    allowed_hosts: string[];
    head_sha?: string;
    repo?: string;
    pr?: number;
    defaults?: unknown;
  }) => Promise<LoadSuiteSummary>;
}

interface ResultModule {
  checkQaResult: (value: unknown) => { ok: boolean; errors: string[]; result?: QaResult };
}

async function loadPortal<T>(rel: string): Promise<T> {
  const href = new URL(rel, import.meta.url).href;
  return import(href) as Promise<T>;
}

/** The browser rule applied to the load target, before the load runner sends anything. */
async function loadRefusal(url: string, input: TessaRunInput): Promise<string | undefined> {
  const allow = checkTarget(url, input.target_kind, input.allowed_hosts, { production: input.production });
  if (!allow.ok) return allow.reason;
  const resolved = await resolveHost(allow.url!.hostname, input);
  return resolved.ok || resolved.reason.endsWith('does not resolve') ? undefined : resolved.reason;
}

export async function runTessa(input: TessaRunInput): Promise<TessaRunOutput> {
  mkdirSync(input.artifact_dir, { recursive: true });
  const story = parseStory(input.storyMarkdown);
  const browser = await runBrowserChecks({
    repo: input.repo,
    pr: input.pr,
    head_sha: input.head_sha,
    storyMarkdown: input.storyMarkdown,
    target_url: input.target_url,
    target_kind: input.target_kind,
    allowed_hosts: input.allowed_hosts,
    allow_private_network: input.allow_private_network,
    production: input.production,
    artifact_dir: join(input.artifact_dir, 'browser'),
    check_timeout_seconds: input.check_timeout_seconds ?? DEFAULT_CHECK_TIMEOUT_SECONDS,
    run_timeout_seconds: input.run_timeout_seconds ?? DEFAULT_RUN_TIMEOUT_SECONDS,
  });

  const loadMod = await loadPortal<LoadModule>('../../portal/src/qa-load/index.ts');
  const loadUrl = input.load_url ?? new URL('/health', input.target_url).toString();
  const refused = await loadRefusal(loadUrl, input);
  const load: LoadSuiteSummary = refused
    ? { target_url: loadUrl, verdict: 'blocked', runs: [{ mode: 'smoke', request_count: 0, error_rate: 0, latency_ms: { p50: 0, p95: 0, p99: 0 }, thresholds: { p95_ms: 0, error_rate: 0 }, verdict: 'blocked', blocked_reason: refused }] }
    : await loadMod.runSuite({
      target_url: loadUrl,
      allowed_hosts: input.allowed_hosts,
      head_sha: input.head_sha,
      repo: input.repo,
      pr: input.pr,
      defaults: input.load_defaults,
    });

  const result = assembleQaResult({
    story: input.story || storyNumber(story.ref, 1),
    repo: input.repo,
    pr: input.pr,
    head_sha: input.head_sha,
    criteria: story.acceptance_criteria,
    browser,
    load,
  });

  const checker = await loadPortal<ResultModule>('../../portal/src/qa/result.ts');
  const checked = checker.checkQaResult(result);
  if (!checked.ok || !checked.result) {
    throw new Error(`result_invalid: ${checked.errors.join('; ')}`);
  }

  const comment = renderCombinedComment(checked.result, { target_url: input.target_url, browser, load });
  assertNoSecrets(checked.result);
  assertNoSecrets(comment);
  writeFileSync(join(input.artifact_dir, 'qa-result.json'), JSON.stringify(checked.result, null, 2));
  writeFileSync(join(input.artifact_dir, 'comment.md'), comment);
  writeFileSync(join(input.artifact_dir, 'browser-result.json'), JSON.stringify(browser, null, 2));
  writeFileSync(join(input.artifact_dir, 'load-result.json'), JSON.stringify(load, null, 2));
  return { result: checked.result, comment, browser, load };
}

export function tessaModuleUrl(): string {
  return pathToFileURL(new URL('./tessa.ts', import.meta.url).pathname).href;
}
