// Secret-shape detection used to refuse writes (process/secrets-rule.md). Never echo the matched value.

// Every check takes time in proportion to the length of the text, because text from a request is scanned before it is
// stored. The token and credential URL checks look for the fixed part in the middle first and then read back over the
// characters before it: a pattern that tries every possible start takes the square of the length on repetitive text.

const TOKEN_RUN = /[A-Za-z0-9_-]/;
/** Two more parts after a dot. The lookahead lets the next search start at the following dot. */
const TOKEN_TAIL = /\.(?=[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/g;

/** The start of the run of matching characters that ends just before `end`. */
function runStart(text: string, end: number, allowed: RegExp): number {
  let i = end;
  while (i > 0 && allowed.test(text[i - 1]!)) i--;
  return i;
}

/** Three base64url parts joined by dots, the first starting with eyJ at a word boundary. */
function hasJwt(text: string): boolean {
  for (const m of text.matchAll(TOKEN_TAIL)) {
    const first = /\beyJ[A-Za-z0-9_-]{10}/.exec(text.slice(runStart(text, m.index, TOKEN_RUN), m.index));
    if (first) return true;
  }
  return false;
}

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const URL_CREDENTIALS = /:\/\/[^\s:/@]+:[^\s@/]+@/g;

/** scheme://user:password@ */
function hasCredentialUrl(text: string): boolean {
  for (const m of text.matchAll(URL_CREDENTIALS)) {
    // One character before the run is kept, so the word boundary is judged as it is in the whole text.
    const from = Math.max(0, runStart(text, m.index, SCHEME_CHAR) - 1);
    if (/\b[a-z][a-z0-9+.-]*$/i.test(text.slice(from, m.index))) return true;
  }
  return false;
}

const PATTERNS: Array<{ name: string; re: { test(value: string): boolean } }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'github-token', re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'aws-access-key-id', re: /\b(AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'jwt', re: { test: hasJwt } },
  { name: 'credential-url', re: { test: hasCredentialUrl } },
  { name: 'signed-url', re: /[?&](X-Amz-Signature|sig|Signature)=[A-Za-z0-9%]{16,}/ },
];

export interface SecretHit { kind: string; path: string }

/** Returns the kinds of secret-shaped values found, never the values themselves. */
export function findSecrets(value: unknown, path = '$'): SecretHit[] {
  if (typeof value === 'string') {
    return PATTERNS.filter((p) => p.re.test(value)).map((p) => ({ kind: p.name, path }));
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => findSecrets(v, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => findSecrets(v, `${path}.${k}`));
  }
  return [];
}

export class SecretRejectedError extends Error {
  readonly code = 'secret_rejected';
  readonly hits: SecretHit[];
  constructor(hits: SecretHit[]) {
    super(`secret_rejected: secret-shaped value at ${hits.map((h) => `${h.path} (${h.kind})`).join(', ')}`);
    this.hits = hits;
  }
}

export function assertNoSecrets(value: unknown): void {
  const hits = findSecrets(value);
  if (hits.length) throw new SecretRejectedError(hits);
}
