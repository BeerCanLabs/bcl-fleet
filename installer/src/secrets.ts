// Secret-shape detection. Never echo the matched value (process/secrets-rule.md).

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'github-token', re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'aws-access-key-id', re: /\b(AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'factory-key', re: /\bfk_[A-Za-z0-9_-]{16,}\b/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'credential-url', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i },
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

/** Drop secret-shaped strings from text that will be printed. */
export function redact(text: string): string {
  let out = text;
  for (const p of PATTERNS) out = out.replace(p.re, `[redacted:${p.name}]`);
  return out;
}
