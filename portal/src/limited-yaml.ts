// YAML from a request, parsed within fixed limits so that one document cannot hold up the portal: its size, its number
// of keys and list items, how deeply it nests, and the time the parser may take. The portal answers every request on
// one thread, so the time limit is what keeps the other requests answered whatever the document looks like.

import { createContext, Script } from 'node:vm';
import { isScalar, parse } from 'yaml';

export interface YamlLimits {
  /** Characters in one document. */
  maxChars: number;
  /** Mapping keys and list items in one document. */
  maxNodes: number;
  maxDepth: number;
  /** Parsing time for one document. A document of the allowed size normally takes a few milliseconds. */
  maxMs: number;
}

export const YAML_LIMITS: YamlLimits = { maxChars: 128 * 1024, maxNodes: 5_000, maxDepth: 40, maxMs: 300 };

/** A document over a limit. The message names the limit, never the content. */
export class YamlLimitError extends Error {
  readonly code = 'document_invalid';
  readonly errors: string[];
  constructor(message: string) {
    super(message);
    this.errors = [message];
  }
}

/** Parsing time shared by every document in one request. */
export class YamlBudget {
  private left: number;
  constructor(ms = 500) { this.left = ms; }
  take(ms: number): void { this.left -= ms; }
  get remaining(): number { return this.left; }
}

/** Open brackets, or columns of indentation and indicators on one line, before a document counts as nested too deeply. */
const MAX_SOURCE_NESTING = 200;

/**
 * Refuses a document whose source could nest deeply, before the parser sees it. The parser calls itself for each level,
 * and running it close to the end of the stack can stop the whole process, which no error handler can catch. Block
 * nesting takes at least a column or an indicator (`-`, `?` or `:`) per level, so counting those bounds it. Text in
 * quotes and comments is counted too; no real document comes near the limit.
 */
function assertShallowSource(text: string): void {
  const tooDeep = () => new YamlLimitError('the document nests too deeply');
  let open = 0;
  let onLine = 0;
  let leading = true;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\n' || c === '\r') { onLine = 0; leading = true; continue; }
    if (c === '[' || c === '{') { if (++open > MAX_SOURCE_NESTING) throw tooDeep(); }
    else if ((c === ']' || c === '}') && open > 0) open--;
    const blank = c === ' ' || c === '\t';
    const indicator = c === '-' || c === '?' || c === ':';
    if (leading && !blank && !indicator) leading = false;
    if (leading || (indicator && /^\s?$/.test(text[i + 1] ?? ''))) { if (++onLine > MAX_SOURCE_NESTING) throw tooDeep(); }
  }
}

const call = new Script('run()');

/** Runs synchronous work with a time limit. Returns null when the time ran out. */
function within<T>(ms: number, work: () => T): { value: T } | null {
  try {
    return { value: call.runInContext(createContext({ run: work }), { timeout: Math.max(1, Math.ceil(ms)) }) as T };
  } catch (err) {
    if ((err as { code?: string }).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw err;
  }
}

/** Refuses a parsed value that holds too many keys and list items or nests too deeply. */
export function assertWithinLimits(value: unknown, limits: Pick<YamlLimits, 'maxNodes' | 'maxDepth'> = YAML_LIMITS): void {
  let nodes = 0;
  const visit = (v: unknown, depth: number): void => {
    if (!v || typeof v !== 'object') return;
    if (depth > limits.maxDepth) throw new YamlLimitError(`the document nests more than ${limits.maxDepth} levels`);
    const children = Array.isArray(v) ? v : Object.values(v);
    nodes += children.length;
    if (nodes > limits.maxNodes) throw new YamlLimitError(`the document has more than ${limits.maxNodes} keys and list items`);
    for (const child of children) visit(child, depth + 1);
  };
  visit(value, 1);
}

/** JSON is read in time that follows its length, so it may be as large as a request, and hold more. */
const JSON_LIMITS = { maxNodes: 50_000, maxDepth: YAML_LIMITS.maxDepth };

/** The value of a text that is JSON, or undefined when it is not. The JSON parser does not call itself for each level. */
export function parseLimitedJson(text: string): { value: unknown } | undefined {
  if (!/^\s*\{/.test(text)) return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  assertWithinLimits(value, JSON_LIMITS);
  return { value };
}

/** Parses one YAML document within the limits. Throws YamlLimitError when it is over one. */
export function parseLimitedYaml(text: string, budget?: YamlBudget, limits: YamlLimits = YAML_LIMITS): unknown {
  if (text.length > limits.maxChars) throw new YamlLimitError(`the document is longer than ${limits.maxChars} characters`);
  assertShallowSource(text);
  const ms = Math.min(limits.maxMs, budget?.remaining ?? limits.maxMs);
  if (ms <= 0) throw new YamlLimitError('the documents in this request take too long to read');
  // The parser compares each new key with every earlier key of the same mapping.
  let comparisons = 0;
  const maxComparisons = (limits.maxNodes * limits.maxNodes) / 2;
  const started = performance.now();
  let done: { value: unknown } | null;
  try {
    done = within(ms, () => parse(text, {
      logLevel: 'error',
      uniqueKeys: (a, b) => {
        if (++comparisons > maxComparisons) throw new YamlLimitError(`the document has more than ${limits.maxNodes} keys and list items`);
        return a === b || (isScalar(a) && isScalar(b) && a.value === b.value);
      },
    }) as unknown);
  } catch (err) {
    if (err instanceof RangeError) throw Object.assign(new YamlLimitError('the document nests too deeply'), { cause: err });
    throw err;
  } finally {
    budget?.take(performance.now() - started);
  }
  if (!done) throw new YamlLimitError('the document takes too long to read');
  assertWithinLimits(done.value, limits);
  return done.value;
}
