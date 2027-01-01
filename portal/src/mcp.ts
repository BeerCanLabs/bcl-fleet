// The portal's calls as MCP tools, over streamable HTTP (docs/calls.md). There is one tool for each call that a program may
// make, from the same list as the OpenAPI document. A tool sends that call to the portal itself, with the AI's own token,
// so every rule and every record is the same as for the call. No sessions and no streams: each POST has one JSON answer.

import { request, type IncomingMessage } from 'node:http';
import { AGENT_HEADER } from './agent-credential.ts';
import { fieldsOf, missingFields, offeredCalls, pathFields, pathFieldSchema, TOLD_FIELD, whoMay, type OfferedCall } from './openapi.ts';

export const MCP_PATH = '/api/mcp';
/** The newest first. */
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const CALL_MS = 120_000;

type Obj = Record<string, unknown>;
const rec = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {});

const calls = new Map(offeredCalls().filter((c) => c.rule.access !== 'public').map((c) => [c.words.name, c]));

function toolOf(c: OfferedCall): Obj {
  const [query, body, told] = [fieldsOf(c.words.query), fieldsOf(c.words.body), c.ai === 'when told'];
  const path = pathFields(c.path);
  const required = [...path, ...query.required, ...body.required, ...(told ? ['toldByPerson'] : [])];
  return {
    name: c.words.name, description: `${c.words.does} ${whoMay(c)}`,
    inputSchema: {
      type: 'object',
      properties: { ...Object.fromEntries(path.map((p) => [p, pathFieldSchema(p)])), ...query.properties, ...body.properties, ...(told ? { toldByPerson: TOLD_FIELD } : {}) },
      ...(required.length ? { required } : {}), additionalProperties: Boolean(c.words.more),
    },
    annotations: { readOnlyHint: c.method === 'GET' },
  };
}

/** The request a tool stands for, or why it cannot be made. */
export function callOf(c: OfferedCall, args: Obj): { path: string; body?: string } | { problem: string } {
  const rest = { ...args };
  let problem = '';
  const path = c.path.replace(/:([a-z]+)/gi, (_, name: string) => {
    const v = rest[name];
    delete rest[name];
    if ((typeof v !== 'string' && typeof v !== 'number') || /^\.{0,2}$/.test(String(v))) { problem ||= `${name} is needed.`; return ''; }
    return encodeURIComponent(v);
  });
  const query = new URLSearchParams();
  for (const name of Object.keys(fieldsOf(c.words.query).properties)) {
    if (rest[name] !== undefined) query.set(name, String(rest[name]));
    delete rest[name];
  }
  problem ||= [...missingFields(c.words.query, args), ...missingFields(c.words.body, args)].map((name) => `${name} is needed.`).join(' ');
  if (problem) return { problem };
  return { path: path + (query.size ? `?${query}` : ''), ...(c.method === 'GET' ? {} : { body: JSON.stringify(rest) }) };
}

/** Sends the call to this same portal, where the request came in. */
function send(req: IncomingMessage, token: string, method: string, path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const forwarded = Object.fromEntries(Object.entries(req.headers).filter(([k]) => k === 'host' || k.startsWith('x-forwarded-'))) as Record<string, string>;
    const out = request({
      host: req.socket.localAddress, port: req.socket.localPort, method, path, timeout: CALL_MS, agent: false,
      headers: { ...forwarded, accept: 'application/json', [AGENT_HEADER]: token, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }) },
    }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (d: Buffer) => parts.push(d)).on('error', reject).on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }));
    });
    out.on('timeout', () => out.destroy(new Error('the portal did not answer in time'))).on('error', reject);
    out.end(body);
  });
}

/** `basePath`: where the portal is below its address. Null: nothing to answer (a notification). */
export async function answerMcp(req: IncomingMessage, token: string, basePath: string, message: Obj): Promise<{ status: number; body: Obj | null }> {
  const id = message.id as string | number | undefined;
  const error = (code: number, text: string, status = 200) => ({ status, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message: text } } });
  const result = (value: Obj) => ({ status: 200, body: { jsonrpc: '2.0', id, result: value } });
  if (message.jsonrpc !== '2.0') return error(-32600, 'This is not a JSON-RPC 2.0 message.', 400);
  const version = req.headers['mcp-protocol-version'];
  if (version !== undefined && !VERSIONS.includes(String(version))) return error(-32600, `This portal speaks MCP ${VERSIONS.join(', ')}.`, 400);
  // A notification, or an answer to something that was never asked.
  if (id === undefined || typeof message.method !== 'string') return { status: 202, body: null };
  const params = rec(message.params);
  if (message.method === 'initialize') {
    return result({
      protocolVersion: VERSIONS.includes(String(params.protocolVersion)) ? params.protocolVersion : VERSIONS[0], capabilities: { tools: {} },
      serverInfo: { name: 'product-portal', version: '1' },
      instructions: 'You act as the person who let you in. Start with fleet_what_is_left or product_what_is_left: each step says who does it and how. A step that is working needs nobody: ask again after its waitSeconds. Steps for the person have a link; give it to them. Send toldByPerson only after you showed the person what would be approved and they told you to.',
    });
  }
  if (message.method === 'ping') return result({});
  if (message.method === 'tools/list') return result({ tools: [...calls.values()].map(toolOf) });
  if (message.method !== 'tools/call') return error(-32601, `There is no method ${message.method.slice(0, 60)}.`);
  const call = calls.get(String(params.name));
  if (!call) return error(-32602, `There is no tool ${String(params.name).slice(0, 60)}.`);
  const said = (text: string, failed: boolean) => result({ content: [{ type: 'text', text }], ...(failed ? { isError: true } : {}) });
  const made = callOf(call, rec(params.arguments));
  if ('problem' in made) return said(made.problem, true);
  try {
    const answer = await send(req, token, call.method, basePath + made.path, made.body);
    return said(answer.status < 400 ? answer.text : `HTTP ${answer.status} ${answer.text}`, answer.status >= 400);
  } catch (err) {
    return said(`The call did not finish: ${(err as Error).message}. Look at what is there before you send it again.`, true);
  }
}
