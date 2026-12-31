// The portal's calls as an OpenAPI document, made from the access table each time (docs/calls.md). An address that is not
// in the table is not in the document, and what the document says about who may use it is what the table decides.

import { aiMay, matchRoute, ROUTES, type AiMay, type RouteRule } from './access-policy.ts';
import { CALLS, NOT_OFFERED, type CallWords } from './calls.ts';

export const OPENAPI_PATH = '/api/openapi.json';

export interface OfferedCall { key: string; method: string; path: string; rule: RouteRule; ai: AiMay; words: CallWords }
type Schema = Record<string, unknown>;

export const TOLD_FIELD: Schema = {
  type: 'string', minLength: 10, maxLength: 500,
  description: 'What the person told you to approve, in their words. Send this only after you showed them what would be approved and they told you to. It is recorded with their name and yours.',
};

/** For people's programs: not the pages, and not what only the fleet's own agents may use. */
const forPrograms = (r: RouteRule): boolean => r.access !== 'page' && r.access !== 'agent' && (r.access !== 'public' || r.path.startsWith('/api/'));

/** Every call of the table that a program may use, in the table's order. */
export function offeredCalls(): OfferedCall[] {
  const ruleOf = (key: string) => { const [method, path] = key.split(' ') as [string, string]; return matchRoute(method, path.split('/').filter(Boolean))?.rule; };
  return ROUTES.filter(forPrograms).flatMap((rule) => {
    // A rule for every method, or for all that is below an address, says too little by itself: the words name each call.
    const open = rule.methods === '*' || rule.path.endsWith('**');
    const keys = open ? Object.keys(CALLS).filter((k) => ruleOf(k) === rule) : rule.methods.split(' ').map((m) => `${m} ${rule.path}`);
    return keys.filter((k) => !(k in NOT_OFFERED)).map((key) => {
      const [method, path] = key.split(' ') as [string, string];
      return { key, method, path, rule, ai: aiMay(rule, method), words: CALLS[key] ?? { name: key.toLowerCase().replace(/[^a-z0-9]+/g, '_'), does: key } };
    });
  });
}

const plain = (segment: string): string => { try { return decodeURIComponent(segment); } catch { return segment; } };
let offered: OfferedCall[] | undefined;
/** The call at an address, with the ids in it. Null when no words name it. */
export function callAt(method: string, parts: readonly string[]): { call: OfferedCall; path: Record<string, string> } | null {
  let best: { call: OfferedCall; path: Record<string, string>; exact: number } | null = null;
  for (const call of offered ??= offeredCalls()) {
    const want = call.path.split('/').filter(Boolean);
    if (call.method !== method || want.length !== parts.length || !want.every((w, i) => w.startsWith(':') || w === parts[i])) continue;
    const exact = want.filter((w) => !w.startsWith(':')).length;
    if (!best || exact > best.exact) best = { call, exact, path: Object.fromEntries(want.flatMap((w, i) => (w.startsWith(':') ? [[w.slice(1), plain(parts[i]!)]] : []))) };
  }
  return best;
}
/** The names of the required fields that a request does not have. */
export function missingFields(fields: CallWords['body'], given: Record<string, unknown>): string[] {
  return fieldsOf(fields).required.filter((k) => given[k] === undefined || given[k] === null || given[k] === '');
}

export const pathFields = (path: string): string[] => [...path.matchAll(/:([a-z]+)/gi)].map((m) => m[1]!);
/** The fields without their `!`, and the names of those that had one. */
export function fieldsOf(fields: Record<string, Schema> = {}): { properties: Record<string, Schema>; required: string[] } {
  const all = Object.entries(fields).map(([k, v]) => [k.replace(/!$/, ''), v, k.endsWith('!')] as const);
  return { properties: Object.fromEntries(all.map(([k, v]) => [k, v])), required: all.filter(([, , r]) => r).map(([k]) => k) };
}
export const pathFieldSchema = (name: string): Schema => ({ type: 'string', description: `The id of the ${name === 'id' ? 'product' : name}.` });

const WHO: Record<RouteRule['access'], string> = {
  public: 'Anyone.', page: '', agent: '', session: 'Anyone who is signed in.', admin: 'A fleet admin.', product: 'The product\'s team, or a fleet admin.',
  member: 'The product\'s team.', team: 'The product\'s team.', handler: '',
};
/** Who may use a call, and what an AI has to know about it. */
export function whoMay(c: OfferedCall): string {
  const who = c.rule.access === 'handler' ? `Signed in; it depends: ${c.rule.handler}.` : WHO[c.rule.access];
  return `${who}${c.ai === 'when told' ? ' A person\'s decision: an AI sends it only when the person told it to.' : ''}`;
}

/** `address`: the portal's own, as the caller reached it. */
export function openApi(address: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const c of offeredCalls()) {
    const body = fieldsOf(c.words.body);
    const told = c.ai === 'when told';
    const query = fieldsOf(c.words.query);
    const parameters = [
      ...pathFields(c.path).map((name) => ({ name, in: 'path', required: true, schema: pathFieldSchema(name) })),
      ...Object.entries(query.properties).map(([name, schema]) => ({ name, in: 'query', required: query.required.includes(name), schema })),
    ];
    (paths[c.path.replace(/:([a-z]+)/gi, '{$1}')] ??= {})[c.method.toLowerCase()] = {
      operationId: c.words.name, summary: c.words.does, description: whoMay(c), 'x-ai': c.ai,
      ...(parameters.length ? { parameters } : {}),
      ...(c.method === 'GET' || (!c.words.body && !told) ? {} : { requestBody: { required: body.required.length > 0 || told, content: { 'application/json': { schema: {
        type: 'object', properties: { ...body.properties, ...(told ? { toldByPerson: TOLD_FIELD } : {}) },
        // A person in a browser does not send it, so it is said in the text and not required for everyone.
        ...(body.required.length ? { required: body.required } : {}), ...(c.words.more ? { additionalProperties: true } : {}),
      } } } } }),
      responses: { '2XX': { description: 'Done. The answer is JSON.', content: { 'application/json': {} } }, default: { description: 'Not done. `error` is a code, `errors` or `message` says why.', content: { 'application/json': {} } } },
      ...(c.rule.access === 'public' ? { security: [] } : {}),
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Product portal', version: '1', description: 'Every call a person\'s program or AI may make. AGENTS.md in the public repo says how an AI signs in. x-ai says what an AI may do with a call: "may", or "when told", which needs toldByPerson in the body.' },
    servers: [{ url: address }],
    security: [{ portalToken: [] }, { bearer: [] }],
    components: { securitySchemes: {
      portalToken: { type: 'apiKey', in: 'header', name: 'X-Portal-Agent-Token', description: 'The access_token from POST /api/ai/token. Use this one for a portal on a factory.' },
      bearer: { type: 'http', scheme: 'bearer', description: 'The same token. A factory in front of the portal removes this header.' },
    } },
    paths,
  };
}
