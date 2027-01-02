// What an AI was about to approve for its person, in the portal's own words (docs/portal-sign-in.md, "An AI gives an
// approval only when told to"). It is written from the request that is carried out, and not from what the AI says about it.
// Of a setting the new value is written too when it is short, and nothing that looks like a secret or says where one is. test/ai-what.test.ts fails when a call
// that an AI may only send when told to has no words here.

import { isDeepStrictEqual } from 'node:util';
import { findSecrets } from './secrets/detect.ts';

type Obj = Record<string, unknown>;
/** `path`: the ids in the address. `body`: what the handler gets. `saved`: what is saved now, for calls that send all of it. */
export interface Asked { path: Record<string, string>; body: Obj; saved?: Obj }

const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {});

/** A value on one line, not too long, and never a secret. */
export function shown(v: unknown, longest = 120): string {
  if (v === undefined || v === null || v === '') return '(not said)';
  const text = (typeof v === 'string' ? v : JSON.stringify(v) ?? '').replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim();
  if (findSecrets(v).length || findSecrets(text).length) return '(looks like a secret, so it is not written down)';
  const chars = [...text];
  return chars.length > longest ? `${chars.slice(0, longest).join('')}...` : text;
}

/** The settings that would change, such as cloud.region, with the value each gets. */
export function changes(before: unknown, after: unknown, path = ''): Array<{ name: string; value: unknown }> {
  if (isDeepStrictEqual(before, after)) return [];
  const [a, b] = [before, after].map((v) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Obj : null));
  // Gone, or no settings of their own: the value is all there is to say.
  if (!b || (!a && (before !== undefined || !Object.keys(b).length))) return [{ name: path, value: after }];
  return [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].flatMap((k) => changes(a?.[k], b?.[k], path ? `${path}.${k}` : k));
}

const LONGEST_VALUE = 100;
const HIDDEN = /secret|password|token|api[_-]?key|private[_-]?key|credential|access[_-]?key/i;
/** A setting's value in quotation marks, so that it can't look like the next setting. */
function settingValue(name: string, v: unknown): string {
  if (v === undefined || v === null || v === '') return 'empty';
  const text = JSON.stringify(v);
  if (HIDDEN.test(name) || HIDDEN.test(text) || /keymaster:/i.test(text)) return '(may say where a secret is, so it is not written down)';
  if (findSecrets(v).length) return shown(v);
  return [...text].length > LONGEST_VALUE ? '(too long to write down)' : shown(text, LONGEST_VALUE);
}
// Who answered and when: the portal writes these itself and takes them from no request.
const OWN = /(^|\.)answered_(by|at)$/;

const settings = (about: string) => ({ body, saved }: Asked): string => {
  const all = changes(saved ?? {}, body).filter((c) => !OWN.test(c.name));
  if (!all.length) return `Save ${about} as it is`;
  return `Change ${about}: ${all.slice(0, 40).map((c) => `${shown(c.name, 80)} ${settingValue(c.name, c.value)}`).join(', ')}${all.length > 40 ? ` and ${all.length - 40} more` : ''}`;
};
const people = (v: unknown): string => (Array.isArray(v) ? v.slice(0, 30).map((m) => `${shown(obj(m).id, 60)} (${shown(obj(m).role, 40)})`).join(', ') + (v.length > 30 ? ` and ${v.length - 30} more` : '') : '(not a list)');
const map = ({ path }: Asked): string => `map ${shown(path.map)} of ${shown(path.product)}`;
const demo = (a: Asked): string => `demo ${shown(a.body.demo)} on ${map(a)}`;

/** By the call, as in calls.ts. */
export const WHAT: Readonly<Record<string, (a: Asked) => string>> = {
  'PUT /api/admin/settings': settings('the fleet configuration'),
  'PUT /portal-api/fleet-settings': settings('the fleet configuration'),
  'PUT /api/admin/products/:id/team-repair': ({ path, body }) => `Set the team of ${shown(path.id)} to ${people(body.team)}`,
  'PUT /api/start-state/:product': ({ path, body }) => `${body.deployFreeze === true ? 'Stop deploys' : 'Let deploys go on'} for ${shown(path.product)}`,
  'POST /api/products/:product/activate': ({ path }) => `Let work on ${shown(path.product)} begin`,
  'POST /api/small-work/:request/start': ({ path }) => `Start the small request ${shown(path.request)}`,
  'POST /api/products/:product/billing/approve': ({ path }) => `Approve that the cost center pays for ${shown(path.product)}`,
  'POST /api/products/:product/billing/withdraw': ({ path }) => `Take back that the cost center pays for ${shown(path.product)}`,
  'POST /api/products/:product/costs/:run/approve': ({ path }) => `Approve the cost of run ${shown(path.run)} of ${shown(path.product)}`,
  'POST /api/products/:product/maps/:map/approve': (a) => `Approve ${map(a)}, revision ${shown(a.body.revision)}${a.body.start === true ? ', and tell Flo to go on it' : ''}`,
  'POST /api/products/:product/maps/:map/go': (a) => `Tell Flo to go on ${map(a)}`,
  'POST /api/products/:product/maps/:map/write-to-flo': (a) => `Write to Flo about ${map(a)}: ${shown(a.body.message, 300)}`,
  'POST /api/products/:product/team': ({ path, body }) => [
    ...(body.add ? [`Add ${shown(body.add)} to the team of ${shown(path.product)}`] : []), ...(body.remove ? [`Take ${shown(body.remove)} off the team of ${shown(path.product)}`] : []),
  ].join('. ') || `Change the team of ${shown(path.product)}, without saying who`,
  'PUT /api/products/:product/team': ({ path, body }) => `Set the team of ${shown(path.product)} to ${people(body.team)}`,
  'PUT /api/products/:product/config': (a) => settings(`the rules of ${shown(a.path.product)}`)(a),
  'POST /api/products/:product/items/:item/approvals': ({ path, body }) => `Approve ${shown(path.item)} of ${shown(path.product)}, version ${shown(body.version)}${body.role ? `, as ${shown(body.role)}` : ''}`,
  'POST /api/products/:product/grooming/epics/:epic/approve': ({ path, body }) => `Approve epic ${shown(path.epic)} of ${shown(path.product)}, version ${shown(body.epic_version)}, and its map, version ${shown(body.map_version)}${body.role ? `, as ${shown(body.role)}` : ''}`,
  'POST /api/demos/:product/:map/sign-offs': (a) => `${a.body.right === false ? 'Say that this is not right' : 'Sign off'}: ${demo(a)}. Seen: ${shown(a.body.seen, 300)}`,
  'POST /api/demos/:product/:map/withdraw': (a) => `Take back the answer about ${demo(a)}. Why: ${shown(a.body.reason, 300)}`,
  'POST /api/demos/:product/:map/interaction': (a) => `${a.body.text ? `Say what has to be tried: ${shown(a.body.text, 300)}` : 'Use the steps of the map again'}, for ${demo(a)}`,
  'POST /api/demos/:product/:map/delegations': (a) => `Let ${shown(obj(a.body.to).kind)} ${shown(obj(a.body.to).id)} sign off ${a.body.demo === undefined ? `every demo on ${map(a)}` : demo(a)}`,
  'POST /api/demos/:product/:map/delegations/:delegation/end': (a) => `End that someone else signs off on ${map(a)} (${shown(a.path.delegation)})`,
  'POST /api/demos/:product/:map/tell-flo': (a) => `Ask Flo to look again at ${map(a)}`,
  'POST /portal-api/products': ({ body }) => `Register ${shown(body.name)}, and let Flo protect the default branch of ${shown(Array.isArray(body.repos) ? body.repos.join(', ') : undefined)}`,
  'POST /portal-api/products/:product/repo': ({ path, body }) => `Answer about the repo of ${shown(path.product)} (${shown(body.action)}), and let Flo protect its default branch`,
  'POST /portal-api/fleet-approvals': ({ body, saved }) => `Approve what the fleet's agents may do, list ${shown(body.list)}: ${shown(saved?.words, 1500)}`,
  'POST /portal-api/fleet-models': ({ body }) => `Choose models: ${Object.entries(obj(body.models)).slice(0, 10).map(([who, model]) => `${shown(who, 40)} gets ${shown(model, 80)}`).join(', ') || '(none said)'}`,
  'POST /portal-api/github-sign-in': () => 'Let product teams set up their repos with one GitHub sign-in',
  'POST /portal-api/agent-jobs': () => 'Let Tessa and Thanos start their CI jobs for every product',
  'PUT /portal-api/setup-approval': ({ body }) => `Approve that each product gets its own team, with ${shown(body.perDay)} new teams a day as normal`,
  'DELETE /portal-api/setup-approval': () => 'Take back that each product gets its own team',
  'POST /portal-api/setup-approval/resume': () => 'Switch new products on again',
  'POST /portal-api/flow-hook': () => 'Let the portal wake Flo by itself',
  'POST /portal-api/fleet-budget': ({ body }) => `Set the fleet's monthly budget to ${shown(body.monthlyUsd)} US dollars`,
  'POST /portal-api/cody-repos': () => 'Let Cody work in the repos of every product',
  // Where the credential is kept is not written down either, only that it was given.
  'PUT /portal-api/thanos-environments/:id': ({ path, body }) => `Record the cloud environment of ${shown(path.id)}: ${['cloud', 'account', 'region', 'environment', 'projectNumber', 'domain', 'hostedZone', 'allowedFrom', 'protectData'].filter((k) => body[k] !== undefined).map((k) => `${k} ${shown(body[k], 200)}`).join(', ')}${body.credentialRef ? ', and where its credential is kept' : ''}`,
  'POST /portal-api/fleet-test-product': () => 'Create the fleet\'s test product, or start it again',
};
