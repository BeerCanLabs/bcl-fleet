// Who may use each address of the portal (docs/portal-sign-in.md, "Who may use each address"). Every request is matched
// against this table before any handler runs. An address that is not in the table is answered 404, so a new route does
// nothing until someone decides here who may use it.

import { AI_PAGE_PATH } from './ai-access.ts';
import type { FleetAgent } from './agent-assertion.ts';
import { SIGNING_AGENTS } from './maps/progress-routes.ts';
import { FLEET_APPROVALS_PAGE } from './ui/fleet-approvals.ts';
import { GITHUB_APP_CALLBACK_PATH, GITHUB_APP_START_PATH } from './setup/github-app-create.ts';
import { REGISTRATION_APP_CALLBACK_PATH, REGISTRATION_APP_START_PATH } from './setup/registration-app.ts';
import { GITHUB_REPO_CALLBACK_PATH } from './setup/github-repo-setup.ts';

export type Access =
  /** Anyone, signed in or not. Kept to sign-in, the health check and static files. */
  | 'public'
  /** A page for a signed-in person. Someone not signed in gets the sign-in page. */
  | 'page'
  /** Any signed-in person. */
  | 'session'
  /** A signed-in person; the handler then decides from the product, repo or request named, and `handler` says how. */
  | 'handler'
  /** A fleet admin. */
  | 'admin'
  /** A member of the product in the address, or a fleet admin. */
  | 'product'
  /** A member of the product in the address. A fleet admin who is not a member may not. */
  | 'member'
  /** Someone on the product's current team list. */
  | 'team'
  /** Only a fleet agent named in `agents`. */
  | 'agent';

export interface RouteRule {
  /** One method, or several separated by a space, or * for every method. */
  methods: string;
  /** `:name` matches one segment; a last `**` matches the rest, or nothing. `:product` is the product the rule is about. */
  path: string;
  access: Access;
  /**
   * The fleet agents that may use this address. On a factory exactly these. A portal that is not on a factory lets any
   * agent with a service credential use the ones that are not for agents only.
   */
  agents?: readonly FleetAgent[];
  /** Only on a portal that runs as a factory add-on; otherwise 404. Elsewhere Thanos and Tessa use the state directory. */
  onFactory?: true;
  /** What the handler checks, for access 'handler'. */
  handler?: string;
  /** The error code someone outside the product gets, always with 404. Default: product_not_found. */
  refusal?: string;
  /** The person who owns the product's cost center may use this address too. */
  costOwner?: true;
  /** A fleet admin may use it for the fleet's own test product, also when not on its team. For access 'member'. */
  testProductAdmin?: true;
  /** A fleet admin or an agent may name a product id that is not registered, such as the fallback product. */
  unregistered?: true;
  /** Only on a portal pointed at a factory; otherwise 404. */
  factoryOnly?: true;
  /** What only a fleet admin may do here, for the refusal message. */
  adminOnly?: string;
  /** The factory is asked again who the person is before this decision is taken. */
  confirm?: true;
  /**
   * What a person's own AI may do here (docs/portal-sign-in.md, "What your AI may do"). Not said: see `aiMay`.
   */
  ai?: AiMay;
}

/** May; only when the person told it to, said in the call and recorded; or only the person themselves. */
export type AiMay = 'may' | 'when told' | 'person only';

/**
 * What a person's own AI may do at an address, on top of what the person may. Without a word in the table it may read
 * and do ordinary work, and may take a decision (`confirm`) only when told to. Pages are for people in a browser: every
 * action on one has a call of its own.
 */
export function aiMay(rule: RouteRule, method: string): AiMay {
  if (rule.ai) return rule.ai;
  if (rule.access === 'page') return 'person only';
  return rule.confirm && method !== 'GET' && method !== 'HEAD' ? 'when told' : 'may';
}

const repair = 'list or repair products with typed team names';

export const ROUTES: readonly RouteRule[] = [
  // Public.
  { methods: 'GET HEAD', path: '/healthz', access: 'public' },
  { methods: 'GET HEAD', path: '/readyz', access: 'public' },
  { methods: 'GET POST', path: '/auth/login', access: 'public' },
  { methods: 'GET', path: '/auth/factory/start', access: 'public' },
  { methods: 'GET', path: '/auth/callback', access: 'public' },
  { methods: 'POST', path: '/auth/logout', access: 'public' },
  // A person's AI asks for a code, and then for its token. Neither says anything about the portal or its people.
  { methods: 'POST', path: '/api/ai/sign-in', access: 'public' },
  { methods: 'POST', path: '/api/ai/token', access: 'public' },
  { methods: 'GET', path: '/ui/flow-client.js', access: 'public' },
  { methods: 'GET', path: '/ui/flow-mascot.webp', access: 'public' },
  { methods: 'GET', path: '/ui/new-product.js', access: 'public' },
  { methods: 'GET', path: '/ui/next-box.js', access: 'public' },

  // Pages. The page handlers check the product team or the fleet admin and answer with a page.
  { methods: 'GET', path: '/', access: 'page' },
  { methods: 'GET', path: '/settings', access: 'page' },
  { methods: 'GET', path: '/ui/setup', access: 'page' },
  { methods: 'GET', path: '/ui/setup/product', access: 'page' },
  { methods: 'GET POST', path: FLEET_APPROVALS_PAGE, access: 'page', confirm: true },
  { methods: 'GET', path: '/ui/register', access: 'page' },
  { methods: '*', path: GITHUB_APP_START_PATH, access: 'page', confirm: true },
  { methods: '*', path: GITHUB_APP_CALLBACK_PATH, access: 'page' },
  { methods: '*', path: REGISTRATION_APP_START_PATH, access: 'page', confirm: true },
  { methods: '*', path: REGISTRATION_APP_CALLBACK_PATH, access: 'page' },
  { methods: 'GET', path: GITHUB_REPO_CALLBACK_PATH, access: 'page' },
  { methods: 'GET POST', path: '/ui/admin/settings', access: 'page' },
  { methods: 'GET', path: '/ui/products', access: 'page' },
  { methods: 'GET POST', path: '/ui/products/:id/github', access: 'page', confirm: true },
  { methods: 'POST', path: '/ui/products/:id/team', access: 'page', confirm: true },
  { methods: 'GET POST', path: '/ui/products/:id/**', access: 'page' },

  // A person's own AI: approved, seen and ended by the person in their browser.
  { methods: 'GET POST', path: AI_PAGE_PATH, access: 'page' },
  { methods: 'POST', path: `${AI_PAGE_PATH}/decide`, access: 'page', confirm: true },
  { methods: 'POST', path: `${AI_PAGE_PATH}/end`, access: 'page' },
  { methods: 'GET', path: '/api/ai/access', access: 'session' },
  { methods: 'POST', path: '/api/ai/end', access: 'session' },
  { methods: 'GET', path: '/api/ai/approvals', access: 'session' },

  // Every call below as one document, and as MCP tools (docs/calls.md). A tool's own call is checked here again.
  { methods: 'GET', path: '/api/openapi.json', access: 'session' },
  { methods: '*', path: '/api/mcp', access: 'session', ai: 'may' },

  // Fleet.
  { methods: 'GET', path: '/api/fleet', access: 'session' },
  { methods: 'GET', path: '/api/setup-context', access: 'session' },
  { methods: 'GET', path: '/api/setup/status', access: 'admin', adminOnly: 'see what is left of fleet setup' },
  { methods: 'GET', path: '/api/new-product/plan', access: 'session' },
  { methods: 'GET', path: '/api/setup/new-product/plan', access: 'session' },
  { methods: 'POST', path: '/api/setup/new-product/confirm', access: 'session' },
  { methods: 'GET', path: '/api/admin/settings', access: 'admin', adminOnly: 'read or change the settings' },
  { methods: 'PUT', path: '/api/admin/settings', access: 'admin', adminOnly: 'read or change the settings', confirm: true },
  { methods: 'GET', path: '/api/admin/team-repairs', access: 'admin', adminOnly: repair, factoryOnly: true },
  { methods: 'PUT', path: '/api/admin/products/:id/team-repair', access: 'admin', adminOnly: repair, factoryOnly: true, confirm: true },

  // Small work, start state, repo lookup, runs and the QA gate: the addresses agents use.
  { methods: 'GET', path: '/api/small-work', access: 'handler', agents: ['flow', 'archie'], handler: 'lists only requests the person may see' },
  { methods: 'POST', path: '/api/small-work', access: 'handler', agents: ['flow'], handler: 'the product that claims the repo' },
  { methods: 'GET', path: '/api/small-work/:request', access: 'handler', agents: ['flow', 'archie'], handler: 'the request\'s product' },
  { methods: 'POST', path: '/api/small-work/:request/size-check', access: 'handler', agents: ['archie'], handler: 'the request\'s product' },
  { methods: 'POST', path: '/api/small-work/:request/start', access: 'handler', agents: ['flow'], handler: 'the request\'s product', ai: 'when told' },
  { methods: 'GET', path: '/api/start-state/:product', access: 'product', agents: ['flow'], unregistered: true },
  { methods: 'PUT', path: '/api/start-state/:product', access: 'product', unregistered: true, ai: 'when told' },
  { methods: 'GET', path: '/api/repos/:owner/:repo', access: 'handler', agents: ['flow', 'archie'], handler: 'the product that claims the repo' },
  { methods: 'POST', path: '/api/runs/start', access: 'handler', agents: ['flow'], handler: 'the product in the body' },
  { methods: 'POST', path: '/api/runs/finish', access: 'handler', agents: ['flow'], handler: 'the product in the body' },
  { methods: 'POST', path: '/api/qa/gate', access: 'handler', agents: ['flow'], handler: 'the product in the body, when one is named' },
  { methods: 'GET', path: '/api/cost-centers/:center/charges', access: 'handler', handler: 'only charges of products the person may see' },

  // Products.
  { methods: 'GET', path: '/api/products', access: 'handler', handler: 'lists only products the person may see' },
  { methods: 'POST', path: '/api/products', access: 'session' },
  { methods: 'GET', path: '/api/products/:product', access: 'product' },
  { methods: 'GET', path: '/api/products/:product/enablement', access: 'product' },
  { methods: 'POST', path: '/api/products/:product/activate', access: 'product', ai: 'when told' },
  { methods: 'GET', path: '/api/products/:product/billing', access: 'product', costOwner: true },
  { methods: 'POST', path: '/api/products/:product/billing/approve', access: 'product', costOwner: true, confirm: true },
  { methods: 'POST', path: '/api/products/:product/billing/withdraw', access: 'product', costOwner: true, confirm: true },
  { methods: 'GET POST', path: '/api/products/:product/estimates', access: 'product' },
  { methods: 'GET', path: '/api/products/:product/estimates/compare', access: 'product' },
  { methods: 'GET', path: '/api/products/:product/costs', access: 'product', costOwner: true },
  { methods: 'POST', path: '/api/products/:product/costs/:run/approve', access: 'product', confirm: true },
  { methods: 'POST', path: '/api/products/:product/maps/:map/approve', access: 'team', refusal: 'comment_forbidden', confirm: true },
  { methods: 'POST', path: '/api/products/:product/maps/:map/go', access: 'team', refusal: 'comment_forbidden', confirm: true },
  { methods: 'POST', path: '/api/products/:product/maps/:map/write-to-flo', access: 'team', refusal: 'comment_forbidden', confirm: true },
  { methods: '*', path: '/api/products/:product/maps/**', access: 'team', refusal: 'comment_forbidden' },
  { methods: 'GET', path: '/api/products/:product/map-approvals/:map', access: 'product', agents: ['archie', 'flow'] },
  { methods: 'POST', path: '/api/products/:product/map-steps/:map', access: 'agent', agents: ['flow'] },
  { methods: 'GET', path: '/api/products/:product/team', access: 'product' },
  { methods: 'POST', path: '/api/products/:product/team', access: 'member', confirm: true },
  { methods: 'PUT', path: '/api/products/:product/team', access: 'handler', handler: 'the product owner (process/approval.md)', confirm: true },
  { methods: 'GET', path: '/api/products/:product/config', access: 'product' },
  { methods: 'PUT', path: '/api/products/:product/config', access: 'handler', handler: 'the product owner (process/approval.md)', confirm: true },
  { methods: 'POST', path: '/api/products/:product/items', access: 'team' },
  { methods: 'GET PUT', path: '/api/products/:product/items/:item', access: 'team' },
  { methods: 'GET', path: '/api/products/:product/items/:item/approvals', access: 'team' },
  { methods: 'POST', path: '/api/products/:product/items/:item/approvals', access: 'team', confirm: true },
  { methods: 'GET', path: '/api/products/:product/grooming', access: 'team', refusal: 'grooming_not_found' },
  { methods: 'POST', path: '/api/products/:product/grooming/propose', access: 'team' },
  { methods: 'POST', path: '/api/products/:product/grooming/epics/:epic/approve', access: 'team', confirm: true },
  { methods: 'POST', path: '/api/products/:product/grooming/epics/:epic/breakdown', access: 'team' },
  { methods: 'GET POST', path: '/api/products/:product/review-rounds', access: 'product', agents: ['flow', 'rev'] },
  // An approved map's demos: for the team, and for whom it named to sign one off. An agent can only sign off.
  { methods: 'GET', path: '/ui/demos/:product/:map', access: 'page' },
  { methods: 'GET', path: '/api/demos/:product/:map', access: 'handler', handler: 'the product team, and whom it named to sign a demo of this map off' },
  { methods: 'POST', path: '/api/demos/:product/:map/sign-offs', access: 'handler', agents: SIGNING_AGENTS, handler: 'the product team, and whom it named to sign this demo off', confirm: true },
  { methods: 'POST', path: '/api/demos/:product/:map/**', access: 'handler', handler: 'the product team', confirm: true },
  { methods: 'GET', path: '/api/products/:product/stories', access: 'product', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/next', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/next-round', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/finish', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/waiting', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/demo-check', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/close-phase', access: 'agent', agents: ['flow'] },
  { methods: 'POST', path: '/api/products/:product/stories/release', access: 'product' },
  { methods: 'GET', path: '/api/products/:product/install-links', access: 'product' },
  { methods: 'GET', path: '/api/products/:product/checks', access: 'product' },
  { methods: 'POST', path: '/api/products/:product/ready', access: 'product', agents: ['flow'] },
  { methods: 'GET', path: '/api/products/:product/epic-reviews/:epic', access: 'product', agents: ['flow', 'rev', 'archie'] },
  { methods: 'PUT', path: '/api/products/:product/epic-reviews/:epic', access: 'agent', agents: ['rev'] },

  // What Thanos and Tessa read and record on a factory (setup/agent-records.ts). None of these changes what a fleet
  // admin decides: the environment record and "Let Thanos create and deploy" are only read.
  { methods: 'GET', path: '/api/agent/products/:product/environment', access: 'agent', agents: ['thanos', 'tessa', 'flow'], onFactory: true },
  { methods: 'GET', path: '/api/agent/products/:product/results', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'PUT DELETE', path: '/api/agent/products/:product/infrastructure/:environment', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'GET', path: '/api/agent/products/:product/deployments/:environment', access: 'agent', agents: ['tessa'], onFactory: true },
  { methods: 'PUT', path: '/api/agent/products/:product/deployments/:environment', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'PUT', path: '/api/agent/products/:product/turns/:environment', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'POST', path: '/api/agent/products/:product/turns/:environment/release', access: 'agent', agents: ['tessa'], onFactory: true },
  { methods: 'PUT', path: '/api/agent/products/:product/previews', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'PUT', path: '/api/agent/products/:product/cicd-job', access: 'agent', agents: ['thanos'], onFactory: true },
  { methods: 'PUT', path: '/api/agent/tessa-setup', access: 'agent', agents: ['tessa'], onFactory: true },

  // Guided setup and intake, used by the portal's own pages.
  { methods: 'GET', path: '/portal-api/setup-context', access: 'session' },
  { methods: 'GET', path: '/portal-api/guided-setup', access: 'session' },
  { methods: 'GET', path: '/portal-api/scope-available', access: 'session' },
  { methods: 'GET', path: '/portal-api/new-product/plan', access: 'session' },
  { methods: 'POST', path: '/portal-api/repo-check', access: 'session' },
  { methods: 'GET', path: '/portal-api/fleet-settings', access: 'admin', adminOnly: 'read or change the fleet configuration' },
  { methods: '*', path: '/portal-api/fleet-settings', access: 'admin', adminOnly: 'read or change the fleet configuration', confirm: true },
  { methods: 'GET', path: '/portal-api/github-org-access', access: 'admin', adminOnly: 'check the fleet\'s GitHub organization' },
  { methods: 'GET', path: '/portal-api/github-apps', access: 'admin', adminOnly: 'create the fleet agents\' GitHub Apps' },
  { methods: 'GET', path: '/portal-api/fleet-budget', access: 'admin', adminOnly: 'see or set the fleet budget' },
  { methods: '*', path: '/portal-api/fleet-approvals', access: 'admin', adminOnly: 'see or approve what the fleet\'s agents may do', confirm: true },
  { methods: 'GET', path: '/portal-api/fleet-models', access: 'admin', adminOnly: 'see or choose the fleet agents\' models' },
  { methods: 'POST', path: '/portal-api/fleet-models', access: 'admin', adminOnly: 'see or choose the fleet agents\' models', confirm: true },
  { methods: 'POST', path: '/portal-api/github-sign-in', access: 'admin', adminOnly: 'allow the GitHub sign-in of product teams', confirm: true },
  { methods: 'POST', path: '/portal-api/agent-jobs', access: 'admin', adminOnly: 'let Tessa and Thanos start their CI jobs', confirm: true },
  { methods: 'GET', path: '/portal-api/setup-approval', access: 'admin', adminOnly: 'approve that each product gets its own team' },
  { methods: '*', path: '/portal-api/setup-approval', access: 'admin', adminOnly: 'approve that each product gets its own team', confirm: true },
  { methods: 'POST', path: '/portal-api/setup-approval/resume', access: 'admin', adminOnly: 'switch new products on again', confirm: true },
  { methods: 'POST', path: '/portal-api/flow-hook', access: 'admin', adminOnly: 'let the portal wake Flo by itself', confirm: true },
  { methods: '*', path: '/portal-api/fleet-budget', access: 'admin', adminOnly: 'see or set the fleet budget', confirm: true },
  { methods: '*', path: '/portal-api/cody-repos', access: 'admin', adminOnly: 'let Cody work in the products\' repos', confirm: true },
  { methods: 'GET', path: '/portal-api/thanos-environments/:id', access: 'admin', adminOnly: 'see or set up Thanos\'s environment for a product' },
  { methods: '*', path: '/portal-api/thanos-environments/:id', access: 'admin', adminOnly: 'see or set up Thanos\'s environment for a product', confirm: true },
  { methods: 'GET', path: '/portal-api/fleet-test-product', access: 'admin', adminOnly: 'see or create the fleet\'s test product' },
  { methods: '*', path: '/portal-api/fleet-test-product', access: 'admin', adminOnly: 'see or create the fleet\'s test product', confirm: true },
  { methods: 'GET', path: '/portal-api/products', access: 'handler', handler: 'lists only products the person is a member of' },
  { methods: 'POST', path: '/portal-api/products', access: 'session' },
  { methods: 'GET', path: '/portal-api/products/:product', access: 'member' },
  { methods: 'GET', path: '/portal-api/products/:product/github', access: 'member' },
  { methods: 'POST', path: '/portal-api/products/:product/github', access: 'member', confirm: true, ai: 'may' },
  { methods: 'POST', path: '/portal-api/products/:product/repo', access: 'member', testProductAdmin: true, confirm: true, ai: 'may' },
  { methods: 'POST', path: '/portal-api/products/:product/prd', access: 'member' },
  { methods: 'GET POST', path: '/portal-api/products/:product/chat', access: 'member' },
  { methods: 'GET', path: '/portal-api/products/:product/archie/:session', access: 'member' },
  { methods: 'GET', path: '/portal-api/products/:product/drafts', access: 'member' },
  { methods: 'GET', path: '/portal-api/products/:product/drafts/:revision', access: 'member' },
];

export interface MatchedRoute {
  rule: RouteRule;
  params: Record<string, string>;
}

const compiled = ROUTES.map((rule) => ({
  rule,
  methods: rule.methods === '*' ? null : new Set(rule.methods.split(' ')),
  segments: rule.path.split('/').filter(Boolean),
}));

/** The rule for a request, from its method and path segments, or null when no rule names it. The first match counts. */
export function matchRoute(method: string, parts: readonly string[]): MatchedRoute | null {
  for (const { rule, methods, segments } of compiled) {
    if (methods && !methods.has(method)) continue;
    const open = segments.at(-1) === '**';
    const fixed = open ? segments.length - 1 : segments.length;
    if (open ? parts.length < fixed : parts.length !== fixed) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < fixed && ok; i++) {
      const want = segments[i]!;
      if (want.startsWith(':')) params[want.slice(1)] = parts[i]!;
      else ok = want === parts[i];
    }
    if (ok) return { rule, params };
  }
  return null;
}
