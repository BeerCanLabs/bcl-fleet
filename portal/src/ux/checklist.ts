// UX verdict checklist. Source of truth: process/ux-verdict.md.

export const UX_CHECKLIST = [
  { id: 'browser-tests', title: 'Browser tests covering the changed screens' },
  { id: 'desktop-screenshot', title: 'Desktop screenshot of each changed screen' },
  { id: 'mobile-screenshot', title: 'Mobile screenshot of each changed screen' },
  { id: 'accessibility', title: 'Accessibility check (labels, keyboard, contrast)' },
] as const;

export type UxChecklistId = (typeof UX_CHECKLIST)[number]['id'];

export interface BrowserTestEvidence {
  ran: boolean;
  passed: boolean;
  details?: string;
}

export interface ScreenshotEvidence {
  captured: boolean;
  passed: boolean;
  paths?: string[];
  details?: string;
}

export interface AccessibilityEvidence {
  ran: boolean;
  passed: boolean;
  details?: string;
}

export interface UxEvidence {
  browserTests: BrowserTestEvidence;
  desktopScreenshots: ScreenshotEvidence;
  mobileScreenshots: ScreenshotEvidence;
  accessibility: AccessibilityEvidence;
}

export interface UxChecklistRow {
  id: UxChecklistId;
  title: string;
  passed: boolean;
  evidence: string;
}
