// Secret-shape detection for Thanos records and output (process/secrets-rule.md). Never echo the matched value.

type Span = [start: number, end: number];
interface Pattern { name: string; test(text: string): boolean; redact(text: string): string }

function shape(name: string, re: RegExp): Pattern {
  const all = new RegExp(re.source, re.flags + 'g');
  return { name, test: (t) => re.test(t), redact: (t) => t.replace(all, `[redacted ${name}]`) };
}

/**
 * JSON web tokens: eyJ and at least 10 characters, a dot, at least 10 characters, a dot, at least 10 characters.
 * Works on whole runs of token characters, so each character is read a fixed number of times whatever the input.
 */
function jwtSpans(text: string): Span[] {
  const spans: Span[] = [];
  const runs = [...text.matchAll(/[A-Za-z0-9_-]+/g)].map((m): Span => [m.index, m.index + m[0].length]);
  for (let i = 0; i + 2 < runs.length; i++) {
    const [a, b, c] = [runs[i]!, runs[i + 1]!, runs[i + 2]!];
    if (b[0] !== a[1] + 1 || c[0] !== b[1] + 1 || text[a[1]] !== '.' || text[b[1]] !== '.' || b[1] - b[0] < 10) continue;
    const start = /(?<![A-Za-z0-9_])eyJ/.exec(text.slice(a[0], a[1]))?.index;
    if (start === undefined || a[1] - (a[0] + start) < 13) continue;
    let end = c[1];
    while (end > c[0] && text[end - 1] === '-') end--;
    if (end - c[0] < 10) continue;
    spans.push([a[0] + start, end]);
    i += 2;
  }
  return spans;
}

const JWT: Pattern = {
  name: 'jwt',
  test: (t) => jwtSpans(t).length > 0,
  redact: (t) => {
    let out = '';
    let pos = 0;
    for (const [a, b] of jwtSpans(t)) { out += t.slice(pos, a) + '[redacted jwt]'; pos = b; }
    return out + t.slice(pos);
  },
};

const PATTERNS: Pattern[] = [
  shape('private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/),
  shape('github-token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/),
  shape('aws-access-key-id', /\b(AKIA|ASIA)[A-Z0-9]{16}\b/),
  shape('aws-secret-access-key', /\b(aws_secret_access_key|AWS_SECRET_ACCESS_KEY)\s*[=:]\s*\S{20,}/),
  shape('slack-token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/),
  shape('google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/),
  shape('google-oauth-token', /\bya29\.[0-9A-Za-z_-]{20,}\b/),
  shape('openai-style-key', /\bsk-[A-Za-z0-9_-]{20,}\b/),
  JWT,
  shape('credential-url', /\b[a-z][a-z0-9+.-]{0,63}:\/\/[^\s:/@]+:[^\s@/]+@/i),
];

export function findSecretKinds(value: unknown): string[] {
  const kinds = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === 'string') { for (const p of PATTERNS) if (p.test(v)) kinds.add(p.name); return; }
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

// Secret pieces of delivered values, for partial echoes (docs/thanos-environments.md, "GCP service-account keys in
// Keymaster, and partial secret echoes", item 3). In memory only.
const pieces = new Set<string>();

/** Fields of a delivered JSON credential that are secrets. client_email and project_id are names, not secrets. */
const SECRET_FIELDS = new Set(['aws_access_key_id', 'accesskeyid', 'aws_secret_access_key', 'secretaccesskey', 'aws_session_token', 'sessiontoken', 'access_token', 'private_key', 'private_key_id', 'client_id', 'refresh_token', 'client_secret']);

function addPiece(v: string): void {
  if (!v || v.length < 8) return;
  for (const f of [v, ...encodedForms(v)]) if (f.length >= 8) pieces.add(f);
}

function addPem(pem: string): void {
  // Only the base64 body is a secret piece; the BEGIN and END lines are public markers (the private-key shape
  // pattern replaces a whole BEGIN line).
  const real = pem.replace(/\\r\\n|\\n|\\r/g, '\n');
  const lines = real.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const body = lines.filter((l) => !/^-----/.test(l));
  for (const l of body) addPiece(l);
  const joined = body.join('\n');
  addPiece(joined);
  addPiece(joined.replace(/\n/g, '\\n'));
  addPiece(joined.replace(/\n/g, '\\\\n'));
  // The body with line breaks removed, so a piece that runs across a line break is still found.
  addPiece(body.join(''));
}

/** Remember a secret that is part of a delivered credential, for example a field or a minted token. */
export function rememberSecretPiece(value: string): void {
  rememberSecretValue(value);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) addPem(value);
  else addPiece(value);
}

function rememberJsonFields(value: string): boolean {
  const t = value.trim();
  if (!t.startsWith('{')) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(t); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v !== 'string' || !SECRET_FIELDS.has(k.toLowerCase())) continue;
    rememberSecretValue(v);
    if (k.toLowerCase() === 'private_key') addPem(v); else addPiece(v);
  }
  return true;
}

export function rememberSecretValue(value: string): void {
  if (value && value.length >= 6) {
    delivered.add(value);
    for (const f of encodedForms(value)) if (f.length >= 6) delivered.add(f);
  }
  if (value) {
    // A JSON credential is remembered whole (above) but not as a source of partial pieces, so its field names and
    // structure are not treated as secret pieces; its secret fields are added below.
    if (rememberJsonFields(value)) return;
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value)) addPem(value);
    else addPiece(value);
  }
}

const TOKEN_CHAR = /[A-Za-z0-9+/=_\-.%\\]/;
const WORD_CHAR = /[A-Za-z0-9]/;
const MIN_TOKEN_RUN = 12;
const MIN_WORD_RUN = 8;

// Every 8-character window of every piece, so a candidate can be rejected quickly before searching the pieces.
let grams = new Set<string>();
let gramsFor = -1;

function partOfPiece(s: string): boolean {
  if (gramsFor !== pieces.size) {
    grams = new Set<string>();
    for (const p of pieces) for (let k = 0; k + MIN_WORD_RUN <= p.length; k++) grams.add(p.slice(k, k + MIN_WORD_RUN));
    gramsFor = pieces.size;
  }
  if (s.length >= MIN_WORD_RUN && !grams.has(s.slice(0, MIN_WORD_RUN))) return false;
  for (const p of pieces) if (p.includes(s)) return true;
  return false;
}

/** Longest length L >= min such that text[i, i+L) is part of a secret piece and stays inside [i, limit). */
function longestPart(text: string, i: number, limit: number, min: number): number {
  if (i + min > limit || !partOfPiece(text.slice(i, i + min))) return 0;
  let lo = min;
  let hi = limit - i;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (partOfPiece(text.slice(i, i + mid))) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/** Replace partial echoes of remembered secret pieces (item 3 of the redaction contract). */
function scrubPartial(text: string): string {
  if (!pieces.size || text.length < MIN_WORD_RUN) return text;
  const spans: Array<[number, number]> = [];
  // Token runs: at least 12 characters of token characters that are a contiguous part of a secret piece.
  let i = 0;
  while (i < text.length) {
    if (!TOKEN_CHAR.test(text.charAt(i))) { i++; continue; }
    let end = i;
    while (end < text.length && TOKEN_CHAR.test(text.charAt(end))) end++;
    let j = i;
    while (j + MIN_TOKEN_RUN <= end) {
      const len = longestPart(text, j, end, MIN_TOKEN_RUN);
      if (len) { spans.push([j, j + len]); j += len; } else j++;
    }
    i = end;
  }
  // Whole words: at least 8 characters, with a digit, starting and ending at a word boundary.
  i = 0;
  while (i < text.length) {
    const boundaryBefore = i === 0 || !WORD_CHAR.test(text[i - 1]!);
    if (!boundaryBefore || !WORD_CHAR.test(text[i]!)) { i++; continue; }
    // Extend to the end of this word, or across single spaces or punctuation to later words.
    let j = i;
    let best = 0;
    let bestEnd = 0;
    while (j < text.length) {
      // move to end of current word
      let e = j;
      while (e < text.length && WORD_CHAR.test(text[e]!)) e++;
      if (e === j) break;
      const cand = text.slice(i, e);
      // A longer run starting at i contains this one, so once this is not part of a piece, no longer run is.
      if (cand.length >= MIN_WORD_RUN && !partOfPiece(cand)) break;
      if (cand.length >= MIN_WORD_RUN && /[0-9]/.test(cand)) { best = cand.length; bestEnd = e; }
      // continue across a separator that is not a word character, if the next char is a word character
      let k = e;
      while (k < text.length && !WORD_CHAR.test(text[k]!)) k++;
      if (k === e || k >= text.length) break;
      if (k - e > 3) break;
      j = k;
      if (k - i > 400) break;
    }
    if (best) { spans.push([i, bestEnd]); i = bestEnd; } else {
      let e = i;
      while (e < text.length && WORD_CHAR.test(text[e]!)) e++;
      i = Math.max(e, i + 1);
    }
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let pos = 0;
  for (const [a, b] of spans) {
    if (a < pos) { if (b > pos) { out += ''; pos = b; } continue; }
    out += text.slice(pos, a) + '[redacted]';
    pos = b;
  }
  return out + text.slice(pos);
}

/** Replace secret-shaped substrings, delivered secret values, and partial echoes of them, in cloud CLI output before it is shown or recorded. */
export function scrub(text: string): string {
  let out = text;
  for (const v of [...delivered].sort((a, b) => b.length - a.length)) out = out.split(v).join('[redacted]');
  out = scrubPartial(out);
  for (const p of PATTERNS) out = p.redact(out);
  return out;
}
