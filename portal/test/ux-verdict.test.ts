import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, resolveConfig } from '../src/config/schema.ts';
import { reviewPlan } from '../src/config/review-plan.ts';
import { changesScreen, isScreenPath } from '../src/ux/screen-change.ts';
import { uxVerdictPlan } from '../src/ux/plan.ts';
import { buildUxVerdict, scoreChecklist } from '../src/ux/verdict.ts';
import type { UxEvidence } from '../src/ux/checklist.ts';

const HEAD = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

const passing: UxEvidence = {
  browserTests: { ran: true, passed: true, details: 'screen tests passed' },
  desktopScreenshots: { captured: true, passed: true, paths: ['desktop.png'] },
  mobileScreenshots: { captured: true, passed: true, paths: ['mobile.png'] },
  accessibility: { ran: true, passed: true, details: 'labels, keyboard, contrast ok' },
};

test('UI files count as a screen change; docs and server files do not', () => {
  assert.equal(isScreenPath('portal/src/ui/registration.html'), true);
  assert.equal(isScreenPath('apps/web/src/App.tsx'), true);
  assert.equal(isScreenPath('portal/src/ui/theme.css'), true);
  assert.equal(isScreenPath('docs/README.md'), false);
  assert.equal(isScreenPath('docs/epic-maps/epic-14.svg'), false);
  assert.equal(isScreenPath('docs/guide.html'), false);
  assert.equal(isScreenPath('docs/components/Example.tsx'), false);
  assert.equal(isScreenPath('Docs/page.html'), false);
  assert.equal(isScreenPath('portal/docs/preview.tsx'), false);
  assert.equal(isScreenPath('portal/src/server.ts'), false);
  assert.equal(changesScreen(['docs/README.md', 'portal/src/config/schema.ts']), false);
  assert.equal(changesScreen(['docs/guide.html', 'docs/components/Example.tsx']), false);
  assert.equal(changesScreen(['docs/README.md', 'portal/src/ui/registration.html']), true);
});

test('UX verdict runs only when fleet.uxDesigner is set and the PR changes a screen', () => {
  const screen = ['portal/src/ui/registration.html'];
  const docs = ['docs/README.md'];
  const docsUi = ['docs/guide.html', 'Docs/components/Example.tsx'];
  assert.deepEqual(uxVerdictPlan({ uxDesignerEnabled: true, files: screen }), { run: true });
  assert.deepEqual(uxVerdictPlan({ uxDesignerEnabled: true, files: docs }), { run: false, reason: 'no-screen-change' });
  assert.deepEqual(uxVerdictPlan({ uxDesignerEnabled: true, files: docsUi }), { run: false, reason: 'no-screen-change' });
  assert.deepEqual(uxVerdictPlan({ uxDesignerEnabled: false, files: screen }), { run: false, reason: 'ux-designer-unset' });
  assert.deepEqual(uxVerdictPlan({ uxDesignerEnabled: false, files: docs }), { run: false, reason: 'ux-designer-unset' });
});

test('all checklist rows passing yields approve', () => {
  const v = buildUxVerdict(HEAD, passing);
  assert.equal(v.outcome, 'approve');
  assert.equal(v.failed.length, 0);
  assert.equal(v.rows.length, 4);
  assert.match(v.comment, /UX verdict: approve/);
  assert.match(v.comment, /Rev's code review is separate and unchanged/);
  assert.match(v.comment, /required for merge or advisory is still open/);
});

test('changes requested lists each failed checklist row', () => {
  const evidence: UxEvidence = {
    ...passing,
    browserTests: { ran: true, passed: false, details: 'login flow failed' },
    accessibility: { ran: false, passed: false },
  };
  const v = buildUxVerdict(HEAD, evidence);
  assert.equal(v.outcome, 'changes_requested');
  assert.deepEqual(v.failed.map((r) => r.id), ['browser-tests', 'accessibility']);
  assert.match(v.comment, /UX verdict: changes requested/);
  assert.match(v.comment, /Failed checklist rows:/);
  assert.match(v.comment, /`browser-tests`/);
  assert.match(v.comment, /login flow failed/);
  assert.match(v.comment, /`accessibility`/);
  assert.match(v.comment, /accessibility check was not run/);
  assert.doesNotMatch(v.comment, /`desktop-screenshot`:/);
});

test('missing screenshot evidence fails closed', () => {
  const rows = scoreChecklist({
    ...passing,
    desktopScreenshots: { captured: false, passed: false },
    mobileScreenshots: { captured: false, passed: false },
  });
  assert.equal(rows.find((r) => r.id === 'desktop-screenshot')?.passed, false);
  assert.equal(rows.find((r) => r.id === 'mobile-screenshot')?.passed, false);
});

test('Rev review plan is unchanged by a screen-changing file list', () => {
  const configured = resolveConfig();
  const docsOnly = { bytes: 2_000, lines: 40, files: ['docs/README.md'] };
  const screen = { bytes: 2_000, lines: 40, files: ['portal/src/ui/registration.html'] };
  const expected = { mode: 'jury' as const, jurors: configured.review.juror_count };
  assert.deepEqual(reviewPlan(configured, docsOnly), expected);
  assert.deepEqual(reviewPlan(configured, screen), expected);
  assert.deepEqual(reviewPlan(DEFAULTS, screen), { mode: 'jury', jurors: 3 });
});

test('secret-shaped evidence is refused', () => {
  assert.throws(
    () => buildUxVerdict(HEAD, { ...passing, browserTests: { ran: true, passed: false, details: 'ghp_' + 'a'.repeat(36) } }),
    /secret_rejected/,
  );
});
