// Words of an agent or the factory, as the portal keeps and shows them.
import { findSecrets } from './detect.ts';

/** Without any one-time code (setup/repo-ownership.ts), whatever shape the text around it has. */
const noCodes = (text: string): string => text.replace(/fleet-owner-[A-Za-z0-9-]+/g, '(code)');

const HIDDEN = ' is not shown: it holds something that looks like a password or key. Read it in the factory.';

/** Whether `keptText` put its own sentence in place of the text, so that nobody is quoted as having said it. */
export const isHidden = (text: string): boolean => text.endsWith(HIDDEN);

/**
 * The start of the text. The whole text is looked at before it is cut, so no part of a secret is left at the cut. A text with
 * something like a secret in it is replaced and not refused: refused, it would leave the run unfinished for good.
 */
export function keptText(text: string, max: number, what: string): string {
  if (findSecrets(text).length) return `${what}${HIDDEN}`;
  return noCodes(text).slice(0, max);
}
