// What each call of the portal does and what it takes, for whoever writes a program or an AI against it. Who may use an
// address is said in one place only, the access table (access-policy.ts): the OpenAPI document (openapi.ts) and the MCP tools
// (mcp.ts) are made from that table and add these words. test/calls.test.ts fails when an address has no words here, when
// words are left over, or when something a person can press on a page has no call.

import { sdlcConsent } from './setup/sdlc-looks.ts';

/** Said at every call that can start Flo on a product that was there before: it is the yes for it. */
const SDLC = sdlcConsent('its main repo');

type Schema = Record<string, unknown>;
export interface CallWords {
  /** The name of the MCP tool, and the operationId in OpenAPI. */
  name: string;
  does: string;
  /** The JSON body, by field. A name that ends with `!` is required. */
  body?: Record<string, Schema>;
  /** The body has more fields than are named. */
  more?: true;
  query?: Record<string, Schema>;
}

const text = (description: string, more: Schema = {}): Schema => ({ type: 'string', description, ...more });
const num = (description: string): Schema => ({ type: 'number', description });
const yes = (description: string): Schema => ({ type: 'boolean', description });
const list = (description: string, items: Schema = { type: 'string' }): Schema => ({ type: 'array', items, description });
const group = (description: string, properties: Record<string, Schema> = {}): Schema => ({ type: 'object', description, ...(Object.keys(properties).length ? { properties } : {}) });
const oneOf = (description: string, ...values: string[]): Schema => ({ type: 'string', enum: values, description });
const team = list('Everyone on the team.', group('A person.', { id: text('How the person signs in, such as user:pat.'), role: text('Such as product_owner, tech_lead or member.') }));
const settings = {
  company_name: text('The company.'),
  github_app_prefix: text('Goes before each fleet GitHub App\'s name, such as fl for fl-flo. Empty: the factory names them.'),
  cloud: group('Where products are deployed.', { target: oneOf('The cloud.', 'aws', 'gcp'), region: text('The region.'), environment: text('The name of the environment.') }),
  new_product: group('How new products are made.', { github_org: text('The GitHub organization.'), repo_visibility: oneOf('Who can see a new repo.', 'private', 'internal', 'public'), backlog_tool: oneOf('Where the backlog lives.', 'github', 'jira'), base_branch: text('The main branch.') }),
  draft: group('The drafting table.', { answer: oneOf('Whether it is there already.', 'already-adopted', 'want-to-adopt'), drafting_table: text('Its repo, as owner/name.') }),
  repo_creation: group('Who may create product repos.', { who: oneOf('Who.', 'any-product-team', 'fleet-admins') }),
  thanos: group('Whether Thanos may create infrastructure and deploy.', { deploys: oneOf('The answer.', 'yes', 'no') }),
};
const productName = { 'name!': text('The product\'s name.') };
const plan = { 'name!': text('The new product\'s name.'), scope_id: text('The product\'s id, in small letters with dashes.') };

export const CALLS: Readonly<Record<string, CallWords>> = {
  // Signing in, and what an AI did.
  'POST /api/ai/sign-in': { name: 'sign_in', does: 'Asks for a code, with which a person lets their AI use the portal as them. No sign-in is needed.', body: { name: text('What the AI calls itself. The person sees it.') } },
  'POST /api/ai/token': { name: 'sign_in_token', does: 'Gives the token once the person has approved. Ask again after `interval` seconds while the error is authorization_pending.', body: { 'device_code!': text('From the sign-in.') } },
  'GET /api/ai/access': { name: 'my_access', does: 'Who you act for, until when, and every AI that acts for that person.' },
  'POST /api/ai/end': { name: 'end_access', does: 'Ends the access. An AI ends its own.', body: { id: text('For a person in a browser: which AI. All of them without it.') } },
  'GET /api/ai/approvals': { name: 'my_approvals', does: 'What the person told their AIs to approve, with the time and the answer.' },

  // What is left.
  'GET /api/setup/status': { name: 'fleet_what_is_left', does: 'What is left of fleet setup: each step with its state, who does it, and the call or link for it. For a step that is working, ask again after its waitSeconds.' },
  'GET /api/products/:product/enablement': { name: 'product_what_is_left', does: 'What is left before the product\'s work goes on by itself: each step with its state, who does it, and the call or link for it. For a step that is working, such as Archie drawing the map, ask again after its waitSeconds.' },

  // Fleet setup.
  'GET /portal-api/guided-setup': { name: 'setup_overview', does: 'What guided setup shows: the choices, the settings, what the portal checked and what is left.' },
  'GET /portal-api/fleet-settings': { name: 'fleet_settings', does: 'The fleet configuration, and what the portal checked.' },
  'PUT /portal-api/fleet-settings': { name: 'save_fleet_settings', does: 'Saves the whole fleet configuration. Send all of it: read it first, and change what is to change.', body: settings, more: true },
  'GET /api/admin/settings': { name: 'admin_settings', does: 'The fleet configuration only.' },
  'PUT /api/admin/settings': { name: 'save_admin_settings', does: 'Saves the whole fleet configuration, like PUT /portal-api/fleet-settings.', body: settings, more: true },
  'GET /portal-api/github-org-access': { name: 'check_github_org', does: 'Whether the fleet\'s GitHub Apps can reach an organization.', query: { 'org!': text('The GitHub organization.') } },
  'GET /portal-api/github-apps': { name: 'github_apps', does: 'The GitHub App of each agent: whether it is there and installed, and the link for the person who installs it. registration: the factory\'s registration app, which creates a product\'s repo.' },
  'GET /portal-api/fleet-budget': { name: 'fleet_budget', does: 'The fleet\'s monthly budget, and the amounts to choose from.' },
  'POST /portal-api/fleet-budget': { name: 'set_fleet_budget', does: 'Sets the fleet\'s monthly budget.', body: { 'monthlyUsd!': num('US dollars for a month, one of the amounts that GET offers.') } },
  'GET /portal-api/fleet-approvals': { name: 'fleet_approvals', does: 'What the agents of this fleet version still have to be approved for: each skill with its version, each permission, and the id of exactly this list. Show it to the person before they decide.' },
  'POST /portal-api/fleet-approvals': { name: 'approve_fleet', does: 'Approves exactly that list, with the person\'s own rights on the factory. If anything changed since it was read, nothing is approved and the answer has the new list.', body: { 'list!': text('The id of the list the person read.') } },
  'GET /portal-api/fleet-models': { name: 'fleet_models', does: 'The model of each agent, and the models to choose from with their prices.' },
  'POST /portal-api/fleet-models': { name: 'set_fleet_models', does: 'Chooses the agents\' models. An agent that is not named keeps its model.', body: { 'models!': group('A model for all, or for each agent by itself.', Object.fromEntries(['all', 'flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].map((r) => [r, text('A model that GET offers.')]))) } },
  'GET /portal-api/setup-approval': { name: 'setup_approval', does: 'Whether a fleet admin approved that each product gets its own team, exactly what that allows, and whether new products are paused.' },
  'PUT /portal-api/setup-approval': { name: 'approve_setup', does: 'Approves once that each product gets its own team on the factory.', body: { 'perDay!': num('How many new teams a day are normal. More of them pause new products.') } },
  'DELETE /portal-api/setup-approval': { name: 'withdraw_setup_approval', does: 'Takes that approval back.' },
  'POST /portal-api/setup-approval/resume': { name: 'resume_new_products', does: 'Switches new products on again after a pause.' },
  'POST /portal-api/github-sign-in': { name: 'allow_github_sign_in', does: 'Lets product teams set up their repos with one GitHub sign-in.' },
  'POST /portal-api/agent-jobs': { name: 'allow_agent_jobs', does: 'Lets Tessa and Thanos start their CI jobs for every product.' },
  'POST /portal-api/flow-hook': { name: 'allow_flow_wake', does: 'Lets the portal wake Flo by itself when work stands still.' },
  'POST /portal-api/cody-repos': { name: 'allow_cody_repos', does: 'Lets Cody work in the repos of every product.' },
  'GET /portal-api/thanos-environments/:id': { name: 'cloud_environment', does: 'Where Thanos deploys a product.' },
  'PUT /portal-api/thanos-environments/:id': { name: 'set_cloud_environment', does: 'Records where Thanos deploys a product. Name where the credential is kept, never the credential.', body: {
    'cloud!': oneOf('The cloud.', 'aws', 'gcp'), 'account!': text('The AWS account or the GCP project.'), 'region!': text('The region.'), 'environment!': text('Its name, such as test.'),
    'credentialRef!': text('Where the credential is kept, such as keymaster:thanos/name.'), projectNumber: text('GCP only: the project\'s number.'), domain: text('A domain of your own.'), hostedZone: text('Its DNS zone.'),
    allowedFrom: { description: 'The network ranges that may open the test environment.' }, protectData: { description: 'Whether the data is kept when the environment is removed.' },
  } },
  'GET /portal-api/fleet-test-product': { name: 'test_product', does: 'The fleet\'s test product, how its setup goes, and its cloud environment.' },
  'POST /portal-api/fleet-test-product': { name: 'create_test_product', does: 'Creates the fleet\'s test product, or starts it again after it failed.' },
  'GET /api/admin/team-repairs': { name: 'team_repairs', does: 'Products whose team has names the factory does not know.' },
  'PUT /api/admin/products/:id/team-repair': { name: 'repair_team', does: 'Gives such a product a team of people the factory knows.', body: { 'team!': team } },
  'GET /api/fleet': { name: 'fleet', does: 'The fleet\'s agents and packages.' },
  'GET /api/setup-context': { name: 'setup_context', does: 'What a new product is made from.' },
  'GET /portal-api/setup-context': { name: 'chat_setup_context', does: 'The same for the setup chat.' },

  // A new product.
  'GET /api/new-product/plan': { name: 'plan_product', does: 'What a new product would get: repo and names. Nothing is made.', query: plan },
  'GET /api/setup/new-product/plan': { name: 'plan_product_setup', does: 'The same plan, with the fleet\'s defaults.', query: plan },
  'GET /portal-api/new-product/plan': { name: 'plan_product_chat', does: 'The same plan, in the words of the setup chat.', query: plan },
  'GET /portal-api/scope-available': { name: 'check_product_id', does: 'Whether a product id is free.', query: { 'id!': text('The product id.') } },
  'POST /portal-api/repo-check': { name: 'check_repo', does: 'Whether the agents are on a repo.', body: { 'repo!': text('The repo, as owner/name.'), connect: yes('True to hear only whether one GitHub sign-in will do it all.') } },
  'POST /portal-api/products': { name: 'register_product', does: `Registers a product. You are its first team member. Then ask what is left. Connecting an existing product is the yes to this: ${SDLC}`, body: {
    ...productName, 'kind!': oneOf('new: the repo is created. existing: the repos are there.', 'new', 'existing'), repos: list('For an existing product: its repos, as owner/name.'),
    'techLead!': text('How the tech lead signs in, such as user:pat.'), pm: text('How the product manager signs in. You, without it.'), productId: text('The product\'s id, in small letters with dashes. Needed for a new product.'),
    purpose: text('What it is for.'), protectBranch: yes('Existing product with one repo: true has Flo report on its default branch. She changes no branch rules. An AI sends true only with toldByPerson.'), costCenter: text('The cost center, with the cost package.'),
    prd: text('The PRD as text, if the person has one already. It is kept, and sent to Archie once the repo is ready. Send `prd` or `file`, not both.'),
    file: { ...group('The PRD as a file, as send_prd takes it.', { name: text('Its name with the ending, such as prd.docx.'), contentBase64: text('The whole file in base64.') }), required: ['name', 'contentBase64'] },
  } },
  'POST /api/products': { name: 'register_product_plain', does: `Registers a product with repos that are there, with a whole team. On a factory it is the yes to this: ${SDLC}`, body: { ...productName, 'repos!': list('Its repos, as owner/name.'), 'techLead!': text('How the tech lead signs in.'), 'pm!': text('How the product manager signs in.'), team }, more: true },

  // A product.
  'GET /portal-api/products': { name: 'my_products', does: 'The products you are on the team of.' },
  'GET /portal-api/products/:product': { name: 'product_setup', does: 'A product, how Flo\'s setup goes, and what she asks about its repo.' },
  'GET /api/products': { name: 'products', does: 'Every product you may see.' },
  'GET /api/products/:product': { name: 'product', does: 'A product, with its costs when the cost package is on.' },
  'GET /portal-api/products/:product/github': { name: 'product_github', does: 'Each repo of the product with the agents that are on it and those that are missing, and what comes next.' },
  'POST /portal-api/products/:product/github': { name: 'change_product_github', does: `Starts Flo, or adds a repo or leaves one out. The GitHub sign-in itself is for the person, on the page. Starting Flo on an existing product is the yes to this: ${SDLC}`, body: { 'action!': oneOf('What to do.', 'flo', 'add-repo', 'leave-out'), repo: text('For add-repo and leave-out: owner/name.') } },
  'POST /portal-api/products/:product/repo': { name: 'answer_about_repo', does: `Answers what Flo asked about the product's repo. For an existing product, check and retry are the yes to this: ${SDLC}`, body: {
    'action!': oneOf('code: get a one-time code that shows the repo is yours. check: Flo looks for it. rename: another name for the new repo. other-repo: another repo instead. drop-repo: without it. retry: start Flo again, or let her look now at her open pull request. leave: do not protect the branch.', 'code', 'check', 'rename', 'other-repo', 'drop-repo', 'retry', 'leave'),
    repoName: text('For rename.'), repo: text('For other-repo: owner/name.'), protectBranch: yes('For check: true has Flo report on the default branch. She changes no branch rules. An AI sends true only with toldByPerson.') } },
  'POST /portal-api/products/:product/prd': { name: 'send_prd', does: 'Sends a PRD to Archie, who draws the map from it. Send `prd` or `file`, not both. For a file the answer has `session.prd`, the text that was read and that Archie gets, and `session.file.notes`, what was not read: show both to the person.', body: {
    prd: text('The PRD as text.'),
    file: { ...group('The PRD as a Word (.docx), PowerPoint (.pptx), PDF, .md or .txt file of up to 10 MB. As an MCP tool call it may have up to 350 KB; send a larger one straight to this address.', { name: text('Its name with the ending, such as prd.docx.'), contentBase64: text('The whole file in base64.') }), required: ['name', 'contentBase64'] },
  } },
  'GET /portal-api/products/:product/chat': { name: 'idea_chat', does: 'The chat with Flo about an idea, as it is now.' },
  'POST /portal-api/products/:product/chat': { name: 'talk_to_flo', does: 'Says something to Flo about an idea, or answers the short PRD she wrote from it.', body: { 'action!': oneOf('say: a message. new: a new idea. confirm: send her PRD to Archie. change: go on talking. retry: again.', 'say', 'new', 'confirm', 'change', 'retry'), message: text('For say and new.'), version: num('For confirm: the version of the PRD you read.') } },
  'GET /portal-api/products/:product/archie/:session': { name: 'archie_progress', does: 'How Archie gets on with a PRD.' },
  'GET /portal-api/products/:product/drafts': { name: 'drafts', does: 'The maps as Archie first drew them, with their history.' },
  'GET /portal-api/products/:product/drafts/:revision': { name: 'draft', does: 'One of those drafts.' },

  // Maps.
  'GET /api/products/:product/maps': { name: 'maps', does: 'The product\'s maps: which revision counts, whether it is approved, and whether Flo was told to go.' },
  'GET /api/products/:product/maps/:map': { name: 'map', does: 'All of a map in the revision that would be approved. Show it to the person before they decide.' },
  'GET /api/products/:product/maps/:map/revisions': { name: 'map_revisions', does: 'The revisions of a map, and how Archie\'s latest change goes.' },
  'GET /api/products/:product/maps/:map/comments': { name: 'map_comments', does: 'The comments on a map.', query: { revision: num('A revision. The current one without it.') } },
  'POST /api/products/:product/maps/:map/comments': { name: 'comment_on_map', does: 'Comments on a part of a map.', body: { 'target!': group('What it is about.', { kind: oneOf('What it is.', 'epic', 'slice', 'demo', 'dependency'), id: text('Its id on the map.') }), 'text!': text('The comment.') } },
  'POST /api/products/:product/maps/:map/send-to-archie': { name: 'send_comments', does: 'Sends the new comments to Archie, who changes the map.' },
  'GET /api/products/:product/maps/:map/talk': { name: 'map_talk', does: 'The talk with Archie about a map.' },
  'POST /api/products/:product/maps/:map/talk': { name: 'talk_to_archie', does: 'Says something to Archie about a map. He answers, or changes it.', body: { 'action!': oneOf('say: a message. retry: again.', 'say', 'retry'), message: text('For say.') } },
  'POST /api/products/:product/maps/:map/approve': { name: 'approve_map', does: 'Approves a map in the revision the person read. It is locked then.', body: { 'revision!': num('The revision the person read.'), start: yes('True also tells Flo to go on it, as tell_flo_to_go does. Only when the person told you both. The approval stays if Flo cannot be told; the answer says why in `start`.') } },
  'POST /api/products/:product/maps/:map/go': { name: 'tell_flo_to_go', does: 'Tells Flo to start work on an approved map. It is given once: after that work that stops goes on by itself, and a second call starts nothing (alreadyStarted).' },
  'POST /api/products/:product/maps/:map/write-to-flo': { name: 'write_to_flo', does: 'Writes to Flo about the work on an approved map. It tells her that what waited for the team is settled, and starts her with it, also when the map rests, the epic was closed and is open again, or a person had stopped a run.', body: { 'message!': text('What the person says to her.') } },
  'GET /api/products/:product/map-approvals/:map': { name: 'map_approval', does: 'Who approved a map, which revision, and what it says.' },

  // Demos of an approved map.
  'GET /api/demos/:product/:map': { name: 'demos', does: 'The demos of an approved map: what is done, what waits, and who signs off. `product.url` is where the running product opens, when it is deployed.' },
  'POST /api/demos/:product/:map/sign-offs': { name: 'sign_off_demo', does: 'Signs a demo off after it was tried, or says that it is not right.', body: { 'demo!': text('The demo\'s id.'), 'seen!': text('What was done and seen.'), right: yes('False when it does not do what it should.'), link: text('An https link to something that shows it.'), checked: text('`checked` of the demo that was tried, so that an older one is not signed off.') } },
  'POST /api/demos/:product/:map/withdraw': { name: 'take_back_sign_off', does: 'Takes an answer about a demo back.', body: { 'demo!': text('The demo\'s id.'), 'reason!': text('Why.') } },
  'POST /api/demos/:product/:map/interaction': { name: 'say_what_to_try', does: 'Says in the team\'s words what has to be tried. Empty: the steps of the map again.', body: { 'demo!': text('The demo\'s id.'), text: text('What has to be tried.') } },
  'POST /api/demos/:product/:map/delegations': { name: 'delegate_sign_off', does: 'Lets a person or an agent sign off for the team.', body: { 'to!': group('Who.', { kind: oneOf('What it is.', 'person', 'agent'), id: text('How the person signs in, or the agent\'s name.') }), demo: text('One demo. All of them without it.') } },
  'POST /api/demos/:product/:map/delegations/:delegation/end': { name: 'end_delegation', does: 'Ends that.' },
  'POST /api/demos/:product/:map/tell-flo': { name: 'tell_flo_to_look', does: 'Asks Flo to look at the map again.' },

  // Team, rules and stories.
  'GET /api/products/:product/team': { name: 'team', does: 'The product\'s team.' },
  'POST /api/products/:product/team': { name: 'change_team', does: 'Adds one person to the team, or takes one off.', body: { add: text('Who to add, such as user:pat.'), remove: text('Who to take off.') } },
  'PUT /api/products/:product/team': { name: 'set_team', does: 'Sets the whole team. For the product owner.', body: { 'team!': team } },
  'GET /api/products/:product/config': { name: 'product_rules', does: 'The product\'s own rules, such as approvals, reviews and budgets.' },
  'PUT /api/products/:product/config': { name: 'set_product_rules', does: 'Sets them. Send only what differs from the defaults: read them first. For the product owner.', body: {}, more: true },
  'GET /api/products/:product/stories': { name: 'stories', does: 'The product\'s stories in work.' },
  'POST /api/products/:product/stories/release': { name: 'release_story', does: 'Gives a stuck story\'s place back, so that it can start again.', body: { 'story!': { description: 'The number of the story\'s issue, or owner/name#number.' } } },
  'GET /api/products/:product/install-links': { name: 'install_links', does: 'The install links of the agents\' GitHub Apps.' },
  'GET /api/products/:product/checks': { name: 'repo_checks', does: 'Which agents are on each repo of the product.' },
  'GET /api/products/:product/review-rounds': { name: 'review_rounds', does: 'The review rounds of the product.' },
  'POST /api/products/:product/review-rounds': { name: 'start_review_round', does: 'Works out a review round from the product\'s rules.', body: { bytes: num('Size of the change in bytes.'), lines: num('Lines changed.'), files: list('Files changed.'), round: num('Which round.') } },
  'POST /api/products/:product/ready': { name: 'check_ready', does: 'Whether stories are ready to start.', body: { 'stories!': list('The stories.', {}) } },
  'GET /api/products/:product/epic-reviews/:epic': { name: 'epic_review', does: 'Rev\'s review of an epic.' },
  'GET /api/repos/:owner/:repo': { name: 'repo_product', does: 'The product that has a repo, and its rules.' },
  'GET /api/start-state/:product': { name: 'deploy_freeze', does: 'Whether deploys of a product are stopped.' },
  'PUT /api/start-state/:product': { name: 'set_deploy_freeze', does: 'Stops deploys of a product, or lets them go on.', body: { 'deployFreeze!': yes('True stops them.') } },

  // Grooming.
  'POST /api/products/:product/items': { name: 'add_item', does: 'Records a story, an epic or a map that needs approvals.', body: { 'id!': text('Its id.'), version: num('Its version.'), content: text('Its text. Approvals then belong to this text.') } },
  'GET /api/products/:product/items/:item': { name: 'item', does: 'One of them.' },
  'PUT /api/products/:product/items/:item': { name: 'change_item', does: 'Records a new version of it.', body: { version: num('Its version.'), content: text('Its text.') } },
  'GET /api/products/:product/items/:item/approvals': { name: 'item_approvals', does: 'Who approved it, and which approvals count.' },
  'POST /api/products/:product/items/:item/approvals': { name: 'approve_item', does: 'Approves it, in the version the person read.', body: { 'version!': num('The version the person read.'), role: text('In which role.'), contentHash: text('The hash of the text that was read.') } },
  'GET /api/products/:product/grooming': { name: 'grooming', does: 'The proposed epics and stories.' },
  'POST /api/products/:product/grooming/propose': { name: 'propose_epics', does: 'Proposes epics from a PRD.', body: { 'prd!': text('The PRD as text.'), start_number: num('The number of the first epic.') } },
  'POST /api/products/:product/grooming/epics/:epic/approve': { name: 'approve_epic', does: 'Approves an epic and its map, in the versions the person read.', body: { role: text('In which role.'), 'epic_version!': num('The version of the epic that was read.'), 'map_version!': num('The version of its map that was read.') } },
  'POST /api/products/:product/grooming/epics/:epic/breakdown': { name: 'break_down_epic', does: 'Breaks an approved epic into stories.' },

  // Small work, runs and costs.
  'GET /api/small-work': { name: 'small_work', does: 'Small requests, such as a bug.', query: { backlog: oneOf('1: only those that wait.', '1', 'true') } },
  'POST /api/small-work': { name: 'ask_small_work', does: 'Asks for a small piece of work on a repo.', body: { 'repo!': text('The repo, as owner/name.'), 'title!': text('What is wanted.'), body: text('More about it.') } },
  'GET /api/small-work/:request': { name: 'small_work_request', does: 'One of them.' },
  'POST /api/small-work/:request/size-check': { name: 'size_small_work', does: 'Records how large it is.', body: { scope: {}, effort: {}, risk: {}, rationale: text('Why.'), splitSuggested: yes('Whether it is better split.') } },
  'POST /api/small-work/:request/start': { name: 'start_small_work', does: 'Starts it, when it may start.' },
  'POST /api/runs/start': { name: 'run_started', does: 'Records that a run began.', body: { 'productId!': text('The product.'), 'runId!': text('The run.') }, more: true },
  'POST /api/runs/finish': { name: 'run_finished', does: 'Records what a run cost.', body: { 'productId!': text('The product.'), 'runId!': text('The run.'), costUsd: num('US dollars.') }, more: true },
  'POST /api/qa/gate': { name: 'qa_gate', does: 'Decides whether a test result counts.', body: { 'result!': {}, current_head_sha: text('The commit under test.'), productId: text('The product, for its own rules.'), attempt_events: {} } },
  'POST /api/products/:product/activate': { name: 'activate_product', does: 'Lets work on the product begin, when its billing is approved.' },
  'GET /api/products/:product/billing': { name: 'billing', does: 'The product\'s billing.' },
  'POST /api/products/:product/billing/approve': { name: 'approve_billing', does: 'Approves that the cost center pays. For its owner.' },
  'POST /api/products/:product/billing/withdraw': { name: 'withdraw_billing', does: 'Takes that back.' },
  'GET /api/products/:product/estimates': { name: 'estimate', does: 'The latest cost estimate.' },
  'POST /api/products/:product/estimates': { name: 'ask_estimate', does: 'Asks for a cost estimate.', body: { stories: num('How many stories.'), deployPoints: num('How many deploys.'), jurorCount: num('How many jurors.'), phase: num('The number of the phase issue.') } },
  'GET /api/products/:product/estimates/compare': { name: 'compare_estimate', does: 'An estimate against what it really cost.', query: { 'phase!': num('The number of the phase issue.') } },
  'GET /api/products/:product/costs': { name: 'costs', does: 'What the product cost.' },
  'POST /api/products/:product/costs/:run/approve': { name: 'approve_cost', does: 'Approves the cost of a run.' },
  'GET /api/cost-centers/:center/charges': { name: 'charges', does: 'What a cost center paid.' },
};

/** Addresses of the table that are for no person's program, and why. */
export const NOT_OFFERED: Readonly<Record<string, string>> = {
  'POST /api/setup/new-product/confirm': 'always refused; saving a product starts Flo',
  'GET /api/openapi.json': 'this list itself',
  'POST /api/mcp': 'this list itself',
};

/** Everything a person can press or send on a page of the portal, and the call that does the same. */
export const PAGE_ACTIONS: ReadonlyArray<{ page: string; action: string; call: string } | { page: string; action: string; personOnly: string }> = [
  { page: '/ui/setup', action: 'Answer the fleet configuration questions and save', call: 'PUT /portal-api/fleet-settings' },
  { page: '/ui/setup', action: 'Set the GitHub Apps\' name prefix', call: 'PUT /portal-api/fleet-settings' },
  { page: '/ui/setup', action: 'Check the GitHub organization', call: 'GET /portal-api/github-org-access' },
  { page: '/ui/setup', action: 'Check again', call: 'GET /portal-api/guided-setup' },
  { page: '/ui/setup', action: 'Create GitHub App for an agent', personOnly: 'GitHub asks the owner to confirm' },
  { page: '/ui/setup', action: 'Install an agent\'s GitHub App', personOnly: 'GitHub asks the owner to confirm' },
  { page: '/ui/setup', action: 'Create the registration app', personOnly: 'GitHub asks the owner to confirm' },
  { page: '/ui/setup', action: 'Install the registration app on all repositories', personOnly: 'GitHub asks the owner to confirm' },
  { page: '/ui/setup', action: 'Set the fleet budget', call: 'POST /portal-api/fleet-budget' },
  { page: '/ui/setup/approvals', action: 'Approve what the agents may do', call: 'POST /portal-api/fleet-approvals' },
  { page: '/ui/setup', action: 'Choose the agents\' models', call: 'POST /portal-api/fleet-models' },
  { page: '/ui/setup', action: 'Create the fleet\'s test product', call: 'POST /portal-api/fleet-test-product' },
  { page: '/ui/setup', action: 'Set up Thanos\'s environment', call: 'PUT /portal-api/thanos-environments/:id' },
  { page: '/ui/setup', action: 'Approve setup for later products', call: 'PUT /portal-api/setup-approval' },
  { page: '/ui/setup', action: 'Take that approval back', call: 'DELETE /portal-api/setup-approval' },
  { page: '/ui/setup', action: 'Switch new products on again', call: 'POST /portal-api/setup-approval/resume' },
  { page: '/ui/setup', action: 'Allow the GitHub sign-in', call: 'POST /portal-api/github-sign-in' },
  { page: '/ui/setup', action: 'Let Cody work in the products\' repos', call: 'POST /portal-api/cody-repos' },
  { page: '/ui/setup', action: 'Let Tessa and Thanos start their CI jobs', call: 'POST /portal-api/agent-jobs' },
  { page: '/ui/setup', action: 'Let the portal wake Flo', call: 'POST /portal-api/flow-hook' },
  { page: '/ui/setup/product', action: 'Check a product id', call: 'GET /portal-api/scope-available' },
  { page: '/ui/setup/product', action: 'See the plan of a new product', call: 'GET /portal-api/new-product/plan' },
  { page: '/ui/setup/product', action: 'Create product', call: 'POST /portal-api/products' },
  { page: '/ui/setup/product', action: 'Answer what Flo asks about the repo', call: 'POST /portal-api/products/:product/repo' },
  { page: '/', action: 'Register a product', call: 'POST /api/products' },
  { page: '/ui/products/:id/github', action: 'Sign in with GitHub, or continue to GitHub', personOnly: 'GitHub asks the person to sign in' },
  { page: '/ui/products/:id/github', action: 'Start Flo', call: 'POST /portal-api/products/:product/github' },
  { page: '/ui/products/:id/github', action: 'Add a repo, or leave one out', call: 'POST /portal-api/products/:product/github' },
  { page: '/ui/products/:id', action: 'Upload a PRD', call: 'POST /portal-api/products/:product/prd' },
  { page: '/ui/products/:id', action: 'Add a person to the team, or take one off', call: 'POST /api/products/:product/team' },
  { page: '/ui/products/:id/chat', action: 'Chat with Flo, and send her PRD to Archie', call: 'POST /portal-api/products/:product/chat' },
  { page: '/ui/products/:id/maps', action: 'See the maps', call: 'GET /api/products/:product/maps' },
  { page: '/ui/products/:id/maps/:map', action: 'Read a map', call: 'GET /api/products/:product/maps/:map' },
  { page: '/ui/products/:id/maps/:map', action: 'Comment', call: 'POST /api/products/:product/maps/:map/comments' },
  { page: '/ui/products/:id/maps/:map', action: 'Send the comments to Archie', call: 'POST /api/products/:product/maps/:map/send-to-archie' },
  { page: '/ui/products/:id/maps/:map', action: 'Talk with Archie', call: 'POST /api/products/:product/maps/:map/talk' },
  { page: '/ui/products/:id/maps/:map', action: 'Approve and start building', call: 'POST /api/products/:product/maps/:map/approve' },
  { page: '/ui/products/:id/maps/:map', action: 'Tell Flo to go', call: 'POST /api/products/:product/maps/:map/go' },
  { page: '/ui/products/:id/maps/:map', action: 'Write to Flo', call: 'POST /api/products/:product/maps/:map/write-to-flo' },
  { page: '/ui/demos/:product/:map', action: 'Sign a demo off, or say it is not right', call: 'POST /api/demos/:product/:map/sign-offs' },
  { page: '/ui/demos/:product/:map', action: 'Take an answer back', call: 'POST /api/demos/:product/:map/withdraw' },
  { page: '/ui/demos/:product/:map', action: 'Say what has to be tried', call: 'POST /api/demos/:product/:map/interaction' },
  { page: '/ui/demos/:product/:map', action: 'Let someone else sign off', call: 'POST /api/demos/:product/:map/delegations' },
  { page: '/ui/demos/:product/:map', action: 'End that', call: 'POST /api/demos/:product/:map/delegations/:delegation/end' },
  { page: '/ui/demos/:product/:map', action: 'Tell Flo', call: 'POST /api/demos/:product/:map/tell-flo' },
  { page: '/settings', action: 'Change the product\'s rules', call: 'PUT /api/products/:product/config' },
  { page: '/settings', action: 'Try a review round', call: 'POST /api/products/:product/review-rounds' },
  { page: '/auth/login', action: 'Sign in', personOnly: 'an AI has its own sign-in, POST /api/ai/sign-in' },
  { page: 'every page', action: 'Sign out', personOnly: 'an AI ends its own access, POST /api/ai/end' },
  { page: '/ui/ai', action: 'Approve or refuse an AI', personOnly: 'an AI must not let in another' },
  { page: '/ui/ai', action: 'End now', call: 'POST /api/ai/end' },
];
