// Tessa's test infrastructure setup (docs/thanos-environments.md section 6): install the Playwright Chromium
// browser as part of setup, check that it launches, and record the result for readiness.

import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { callPortal, onFactory } from '../../access/factory-addon.ts';

export interface TessaSetupRecord {
  browser: 'chromium';
  installed: boolean;
  launches: boolean;
  version?: string;
  reason?: string;
  checkedAt: string;
}

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.BCL_FLEET_STATE_DIR || '.bcl-fleet-state');
}

export async function setupTessa(stateDir: string, opts: { install?: boolean; withDeps?: boolean } = {}): Promise<TessaSetupRecord> {
  let reason: string | undefined;
  if (opts.install !== false) {
    const require = createRequire(import.meta.url);
    const cli = join(dirname(require.resolve('playwright/package.json')), 'cli.js');
    const args = [cli, 'install', ...(opts.withDeps ? ['--with-deps'] : []), 'chromium'];
    const r = spawnSync(process.execPath, args, { stdio: 'inherit' });
    if (r.status !== 0) reason = `playwright install chromium failed (exit ${r.status})`;
  }
  let launches = false;
  let version: string | undefined;
  try {
    const browser = await chromium.launch({ headless: true });
    version = browser.version();
    const page = await browser.newPage();
    await page.setContent('<p>tessa</p>');
    launches = (await page.textContent('p')) === 'tessa';
    await browser.close();
  } catch (e) {
    if (!process.env.QA_BROWSER_PATH) {
      try {
        const browser = await chromium.launch({ headless: true, executablePath: '/usr/bin/google-chrome' });
        version = browser.version();
        launches = true;
        await browser.close();
      } catch { /* fall through */ }
    }
    if (!launches) reason = reason ?? `the Playwright browser does not launch: ${(e as Error).message.split('\n')[0]}`;
  }
  const record: TessaSetupRecord = { browser: 'chromium', installed: launches, launches, ...(version ? { version } : {}), ...(reason && !launches ? { reason } : {}), checkedAt: new Date().toISOString() };
  const file = join(stateDir, 'tessa', 'setup.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(record, null, 2) + '\n');
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const i = argv.indexOf('--state-dir');
  const stateDir = resolve(i >= 0 ? argv[i + 1]! : defaultStateDir());
  const record = await setupTessa(stateDir, { install: !argv.includes('--no-install'), withDeps: argv.includes('--with-deps') });
  console.log(JSON.stringify(record, null, 2));
  // On a factory the portal shows whether Tessa is ready, so it is told.
  const told = !onFactory() || await callPortal('PUT', '/api/agent/tessa-setup', record).then(() => true, (e: Error) => { console.error(`the setup could not be recorded in the Product Portal: ${e.message}`); return false; });
  process.exit(record.launches && told ? 0 : 1);
}
