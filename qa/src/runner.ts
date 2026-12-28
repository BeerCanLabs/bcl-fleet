import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import { checkTarget, navigationAllowed } from './allowlist.ts';
import { launchGuardedBrowser, type GuardedBrowser } from './guard.ts';
import { resolveHost } from './network.ts';
import { assertNoSecrets } from './secrets.ts';
import { criterionText, deriveSteps, isUiCriterion, parseStory } from './story.ts';
import type {
  BrowserRunInput,
  BrowserStep,
  CriterionReport,
  QaBrowserResult,
  Verdict,
} from './types.ts';

function nowIso(): string {
  return new Date().toISOString();
}

function resolveUrl(base: string, path: string | undefined): string {
  return new URL(path && path.length ? path : '/', base).toString();
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout: ${label} exceeded ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runStep(page: Page, step: BrowserStep, base: string, allowed_hosts: string[], timeout: number): Promise<void> {
  if (step.action === 'goto') {
    const url = resolveUrl(base, step.path);
    if (!navigationAllowed(url, allowed_hosts)) throw new Error(`navigation to ${url} is not on the allow-list`);
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    if (!response) throw new Error(`no response from ${url}`);
    if (response.status() >= 400) throw new Error(`HTTP ${response.status()} from ${url}`);
    return;
  }
  if (step.action === 'click') {
    if (!step.selector) throw new Error('click needs a selector');
    await page.click(step.selector, { timeout });
    return;
  }
  if (step.action === 'fill') {
    if (!step.selector) throw new Error('fill needs a selector');
    await page.fill(step.selector, step.value ?? '', { timeout });
    return;
  }
  if (step.action === 'expect_text') {
    if (!step.text) throw new Error('expect_text needs text');
    await page.getByText(step.text, { exact: false }).first().waitFor({ timeout });
    return;
  }
  if (step.action === 'expect_visible') {
    if (!step.selector) throw new Error('expect_visible needs a selector');
    await page.locator(step.selector).first().waitFor({ state: 'visible', timeout });
    return;
  }
  if (step.action === 'expect_url') {
    const expected = resolveUrl(base, step.path);
    await page.waitForURL(expected, { timeout });
    return;
  }
  throw new Error(`unknown action`);
}

function verdictOf(criteria: CriterionReport[], blocked: boolean): Verdict {
  if (blocked) return 'blocked';
  if (criteria.some((c) => c.result === 'fail')) return 'fail';
  if (criteria.some((c) => c.result === 'pass')) return 'pass';
  return 'blocked';
}

export async function runBrowserChecks(input: BrowserRunInput): Promise<QaBrowserResult> {
  const started_at = nowIso();
  mkdirSync(input.artifact_dir, { recursive: true });
  const story = parseStory(input.storyMarkdown);
  const storyRef = story.ref ?? '#unknown';
  const allow = checkTarget(input.target_url, input.target_kind, input.allowed_hosts, { production: input.production });
  const policy = { allowed_hosts: input.allowed_hosts, allow_private_network: input.allow_private_network };

  const blockedResult = (reason: string): QaBrowserResult => {
    const result: QaBrowserResult = {
      kind: 'qa-result',
      check: 'browser',
      repo: input.repo,
      pr: input.pr,
      head_sha: input.head_sha,
      story: storyRef,
      target_url: input.target_url,
      target_kind: input.target_kind,
      verdict: 'blocked',
      criteria: story.acceptance_criteria.map((ac) => ({
        id: ac.id,
        text: criterionText(ac),
        result: isUiCriterion(ac) ? 'fail' : 'skipped',
        evidence: { console_errors: [], network_errors: [], log: reason, reason },
      })),
      checks: ['browser'],
      artifacts: [],
      agent: { role: 'qa', agentName: 'Tessa' },
      started_at,
      finished_at: nowIso(),
      blocked_reason: reason,
    };
    assertNoSecrets(result);
    writeFileSync(join(input.artifact_dir, 'qa-result.json'), JSON.stringify(result, null, 2));
    return result;
  };

  if (!allow.ok) return blockedResult(allow.reason ?? 'target refused');
  const resolved = await resolveHost(allow.url!.hostname, policy);
  // A name that does not resolve is left to the browser run, which reports an unreachable preview.
  if (!resolved.ok && !resolved.reason.endsWith('does not resolve')) return blockedResult(resolved.reason);

  const checkMs = input.check_timeout_seconds * 1000;
  const runDeadline = Date.now() + input.run_timeout_seconds * 1000;
  let guarded: GuardedBrowser | undefined;
  const criteria: CriterionReport[] = [];
  const artifacts: string[] = [];
  let previewUnreachable = false;

  try {
    guarded = await launchGuardedBrowser(policy);
    for (const ac of story.acceptance_criteria) {
      if (Date.now() > runDeadline) {
        criteria.push({
          id: ac.id,
          text: criterionText(ac),
          result: isUiCriterion(ac) ? 'fail' : 'skipped',
          evidence: {
            console_errors: [],
            network_errors: [],
            log: `timeout: total run exceeded ${input.run_timeout_seconds}s`,
            reason: 'run timeout',
          },
        });
        continue;
      }
      if (!isUiCriterion(ac)) {
        criteria.push({
          id: ac.id,
          text: criterionText(ac),
          result: 'skipped',
          evidence: {
            console_errors: [],
            network_errors: [],
            log: `skipped: verify=${ac.verify || 'unset'} is not a UI check`,
            reason: 'not a UI criterion',
          },
        });
        continue;
      }

      const steps = deriveSteps(ac);
      if (!steps.length) {
        criteria.push({
          id: ac.id,
          text: criterionText(ac),
          result: 'fail',
          evidence: {
            console_errors: [],
            network_errors: [],
            log: 'no browser steps could be derived from this UI criterion',
            reason: 'no browser steps',
          },
        });
        continue;
      }

      const refusedBefore = guarded.refused.length;
      let leftList: string | undefined;
      const page = await guarded.browser.newPage();
      page.setDefaultTimeout(checkMs);
      page.setDefaultNavigationTimeout(checkMs);
      const console_errors: string[] = [];
      const network_errors: string[] = [];
      const log: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') console_errors.push(msg.text());
      });
      page.on('pageerror', (err) => console_errors.push(err.message));
      page.on('requestfailed', (req) => {
        network_errors.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? 'failed'}`);
      });
      page.on('response', (res) => {
        if (res.status() >= 400) network_errors.push(`${res.request().method()} ${res.url()} HTTP ${res.status()}`);
      });
      // Every hop of a top-level navigation, including one the guard refuses before it is sent.
      page.on('request', (req) => {
        if (req.isNavigationRequest() && req.frame() === page.mainFrame() && !navigationAllowed(req.url(), input.allowed_hosts)) {
          leftList ??= `left allow-list: ${new URL(req.url()).origin}`;
        }
      });
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame() && frame.url() && frame.url() !== 'about:blank' && !navigationAllowed(frame.url(), input.allowed_hosts)) {
          console_errors.push(`left allow-list: ${frame.url()}`);
        }
      });

      const screenshot = join(input.artifact_dir, `${ac.id}.png`);
      let result: CriterionReport['result'] = 'pass';
      try {
        await withTimeout((async () => {
          for (const [i, step] of steps.entries()) {
            log.push(`step ${i + 1}: ${step.action}${step.path ? ` ${step.path}` : ''}${step.selector ? ` ${step.selector}` : ''}${step.text ? ` "${step.text}"` : ''}`);
            await runStep(page, step, input.target_url, input.allowed_hosts, checkMs);
          }
        })(), checkMs * Math.max(steps.length, 1), `${ac.id}`);
      } catch (err) {
        result = 'fail';
        const message = err instanceof Error ? err.message : String(err);
        log.push(message);
        if (/net::ERR_|NS_ERROR_|ECONNREFUSED|preview/i.test(message) && steps[0]?.action === 'goto' && !leftList) previewUnreachable = true;
      }
      try {
        await withTimeout(
          page.screenshot({ path: screenshot, fullPage: true, timeout: Math.min(checkMs, 5_000) }),
          Math.min(checkMs, 5_000),
          `${ac.id} screenshot`,
        );
        artifacts.push(screenshot);
      } catch (err) {
        log.push(`screenshot failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await withTimeout(page.close({ runBeforeUnload: false }), 3_000, `${ac.id} close`).catch(() => undefined);
      network_errors.push(...guarded.refused.slice(refusedBefore));
      leftList ??= console_errors.find((e) => e.startsWith('left allow-list:'));
      if (leftList) {
        result = 'fail';
        log.push(leftList);
      }
      criteria.push({
        id: ac.id,
        text: criterionText(ac),
        result,
        evidence: {
          screenshot,
          console_errors,
          network_errors,
          log: log.join('\n'),
          reason: result === 'fail' ? log.at(-1) : undefined,
        },
      });
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return blockedResult(`browser failed to start: ${reason}`);
  } finally {
    if (guarded) await guarded.close();
  }

  const ui = criteria.filter((c) => c.result !== 'skipped');
  const blocked = previewUnreachable && ui.every((c) => c.result === 'fail');
  const result: QaBrowserResult = {
    kind: 'qa-result',
    check: 'browser',
    repo: input.repo,
    pr: input.pr,
    head_sha: input.head_sha,
    story: storyRef,
    target_url: input.target_url,
    target_kind: input.target_kind,
    verdict: verdictOf(criteria, blocked),
    criteria,
    checks: ['browser'],
    artifacts,
    agent: { role: 'qa', agentName: 'Tessa' },
    started_at,
    finished_at: nowIso(),
    blocked_reason: blocked ? 'preview unreachable' : undefined,
  };
  assertNoSecrets(result);
  writeFileSync(join(input.artifact_dir, 'qa-result.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(input.artifact_dir, 'error-log.txt'), criteria.map((c) => `# ${c.id} ${c.result}\n${c.evidence.log}\n${c.evidence.console_errors.join('\n')}\n${c.evidence.network_errors.join('\n')}`).join('\n\n'));
  return result;
}
