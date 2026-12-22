// Secret-shape detection for Thanos records and output (process/secrets-rule.md). Never echo the matched value.

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'github-token', re: /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'aws-access-key-id', re: /\b(AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { name: 'aws-secret-access-key', re: /\b(aws_secret_access_key|AWS_SECRET_ACCESS_KEY)\s*[=:]\s*\S{20,}/ },
  { name: 'slack-token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'google-oauth-token', re: /\bya29\.[0-9A-Za-z_-]{20,}\b/ },
  { name: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'credential-url', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i },
];

export function findSecretKinds(value: unknown): string[] {
  const kinds = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') { for (const p of PATTERNS) if (p.re.test(v)) kinds.add(p.name); return; }
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return [...kinds];
}

export class SecretRejectedError extends Error {
  readonly code = 'secret_rejected';
  constructor(kinds: string[]) {
    super(`secret_rejected: secret-shaped value (${kinds.join(', ')}); store the secret in the secret store and record only its reference`);
  }
}

export function assertNoSecrets(value: unknown): void {
  const kinds = findSecretKinds(value);
  if (kinds.length) throw new SecretRejectedError(kinds);
}

// Values delivered to Thanos at run time (for example a Keymaster credential delivered by the factory harness).
// Kept in memory only, so they are redacted from output even when they do not look like a known secret shape.
const delivered = new Set<string>();

/** Encoded forms a cloud CLI can echo a value in: URL-encoded (percent-encoded, or + for a space) and JSON-escaped. */
function encodedForms(value: string): string[] {
  const forms = new Set<string>();
  const pct = encodeURIComponent(value);
  forms.add(pct);
  forms.add(pct.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  // Percent-encode every character that is not a letter or digit, as some encoders do.
  forms.add([...value].map((ch) => (/[A-Za-z0-9]/.test(ch) ? ch : [...new TextEncoder().encode(ch)].map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join(''))).join(''));
  for (const f of [...forms]) forms.add(f.replace(/%20/g, '+'));
  forms.add(JSON.stringify(value).slice(1, -1));
  forms.delete(value);
  return [...forms];
}

export function rememberSecretValue(value: string): void {
  if (value && value.length >= 6) {
    delivered.add(value);
    for (const f of encodedForms(value)) if (f.length >= 6) delivered.add(f);
  }
}

/** Replace secret-shaped substrings, and delivered secret values, in cloud CLI output before it is shown or recorded. */
export function scrub(text: string): string {
  let out = text;
  for (const v of [...delivered].sort((a, b) => b.length - a.length)) out = out.split(v).join('[redacted]');
  for (const p of PATTERNS) out = out.replace(new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g'), `[redacted ${p.name}]`);
  return out;
}
