// Secret-shape detection used to refuse writes (process/secrets-rule.md). Never echo the matched value.

/**
 * JSON web tokens: eyJ and at least 10 characters, a dot, at least 10, a dot, at least 10. Reads whole runs of token
 * characters, so the time grows with the length of the text whatever it holds (from thanos/src/secrets.ts).
 */
function hasJwt(text: string): boolean {
  const runs = [...text.matchAll(/[A-Za-z0-9_-]+/g)].map((m): [number, number] => [m.index, m.index + m[0].length]);
  for (let i = 0; i + 2 < runs.length; i++) {
    const [a, b, c] = [runs[i]!, runs[i + 1]!, runs[i + 2]!];
    if (b[0] !== a[1] + 1 || c[0] !== b[1] + 1 || text[a[1]] !== '.' || text[b[1]] !== '.' || b[1] - b[0] < 10) continue;
    const start = /(?<![A-Za-z0-9_])eyJ/.exec(text.slice(a[0], a[1]))?.index;
    if (start === undefined || a[1] - (a[0] + start) < 13) continue;
    let end = c[1];
    while (end > c[0] && text[end - 1] === '-') end--;
    if (end - c[0] >= 10) return true;
  }
  return false;
}

const PATTERNS: Array<{ name: string; re: { test: (text: string) => boolean } }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'github-token', re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'aws-access-key-id', re: /\b(AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'jwt', re: { test: hasJwt } },
  { name: 'credential-url', re: /\b[a-z][a-z0-9+.-]{0,63}:\/\/[^\s:/@]+:[^\s@/]+@/i },
  { name: 'signed-url', re: /[?&](X-Amz-Signature|sig|Signature)=[A-Za-z0-9%]{16,}/ },
];

export interface SecretHit { kind: string; path: string }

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
