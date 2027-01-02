// Minimal HTTP head for the portal. Sign-in goes through the BCL Agent Factory (docs/portal-sign-in.md):
// the portal is an OAuth client of the factory and creates a session only for a person the factory verified.
// Dependencies are injected. A development typed-name stub exists, off by default (PORTAL_DEV_TYPED_LOGIN).
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data; PORTAL_BASE_PATH or
// ADDON_BASE_PATH, default none (served from /);
// PORTAL_FALLBACK_PRODUCT_ID, default fallback)

// List the cost module with FLEET_MODULES=cost or FLEET_CONFIG pointing at { "modules": ["cost"] }.
// Core never imports the cost module; listed modules arrive through the fleet loader.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { constants, readFileSync } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { gzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, ConfigResolver, FileConfigStore, InMemoryLastResolvedLog, type LastResolvedLog } from './config/store.ts';
import { resolveConfig, uxDesignerEnabled, type ConfigOverrides } from './config/schema.ts';
import { gateCountedQaResult } from './qa/gate.ts';
import { type ReviewRoundRecord, startReviewRound } from './config/review-round.ts';
import { FileReviewRoundStore, InMemoryReviewRoundStore } from './config/review-rounds-store.ts';
import { KeptFileError } from './kept-file.ts';
import { FileStoryBoard, movedAt, StoryBoard } from './stories/board.ts';
import { phaseBudget, smallWorkHold } from './stories/budget.ts';
import { answerStories, placeSaid, recordMeasured, recordRunCost, runPlace, keptStory, knownStories } from './stories/routes.ts';
import { FileRunCostStore, RunCostStore, type CostAgent } from './stories/run-costs.ts';
import { costAgentsFrom, FactoryCosts, runCostsItem, whyNoCosts } from './stories/factory-costs.ts';
import { isDataFolderWrite, removeLeftoverTemporaryFiles } from './data-folder-write.ts';
import { errorEntry, writeLog, type LogEntry } from './request-log.ts';
import { FileProductRegistry, InMemoryProductRegistry, mainRepoWaited, productNameProblem, RegistryFileError, slugify, type FlowRunRecord, type Product, type RegistrationInput } from './registry/product.ts';
import { type TeamMember } from './registry/product.ts';
import { GroomingWorkspace } from './grooming/workspace.ts';
import { actorOnTeam, epicItemId, mapItemId } from './grooming/gate.ts';
import { formatBreakdown } from './grooming/breakdown.ts';
import { isProductMember, managesTeam, whyNotRemoved, whyNotTeam } from './intake/access.ts';
import { ArchieIntakeStore, checkedPrd, IntakeError, type ArchieSession } from './intake/store.ts';
import { parsePrd } from './grooming/prd.ts';
import { newProductPage } from './ui/new-product.ts';
import { nextBox } from './ui/next-box.ts';
import { WaitingPrdStore, type WaitingPrd } from './intake/waiting-prd.ts';
import { DraftError, DraftStore, publicDraft, type DraftRevision } from './intake/drafts.ts';
import { ProductDraftStore } from './product-drafts.ts';
import { ArchieRunStore, publicArchieRun } from './intake/archie-runs.ts';
import { againText, MOST_REFUSED_MS, orAgain, OUT_OF_STEPS, waitsForStart, type Again } from './intake/again.ts';
import { ARCHIE_END_FAILED, FactoryArchieRunner, archieAgentIdFromEnv, type ArchieRunRecord, type ArchieStartResult, type LaterTry } from './intake/factory-archie.ts';
import { IntentMapUpdater } from './intake/intent-map-updater.ts';
import { portalRuns, reconcilerSettings, RunReconciler, systemClock, type RaisedAlert, type ReconcilerClock, type ReconcilerSettings } from './fleet/run-reconciler.ts';
import { heldUpText, isHeldUp, isUnfinished, viewStores } from './fleet/run-watch.ts';
import { FactoryClient, rec as recordOf, type FactoryAnswer } from './setup/factory-client.ts';
import { ProductTeams } from './setup/product-teams.ts';
import { FlowTurns, waitsIn } from './stories/flow-turns.ts';
import { lookAtAwaited } from './fleet/awaited-runs.ts';
import { factoryPrices, roleAgentsFrom } from './setup/factory-prices.ts';
import { SERVICE_READER, type FlowRunAuthorization } from './setup/flow-run.ts';
import { StartAttempts } from './setup/start-attempts.ts';
import { IntentMapResultError, intentMapFromResult, approvalIsFor, epicIdOf, epicNumberIn, ranOutOfSteps, saidBy } from './intake/archie-result.ts';
import { archieSessionPage, draftPage, intakeForbiddenPage, productPage, productsPage, repoSetupPage } from './ui/intake.ts';
import { renderMapHtml, type PageLinks } from '../../packages/map-design-system/src/render.ts';
import { ApprovalError, ApprovalsFileError, FileApprovalStore, InMemoryApprovalStore } from './approval/store.ts';
import { hashContent, hashDocument, hashEpicMap } from './approval/content.ts';
import type { ApprovalInput } from './approval/count.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { sentStatus, whyStatus } from './answer-status.ts';
import { forTeam, type InstallationInspector, validateRepos } from './github/validate.ts';
import type { ProductRegistry } from '../../access/interface.ts';
import { FileSmallWorkStore, InMemorySmallWorkStore, type SmallWorkRequest } from './triage/store.ts';
import { FileProductStartState, InMemoryProductStartState } from './triage/product-state.ts';
import { DEFAULT_FALLBACK_PRODUCT_ID, recordSizeCheck, startSmallWork, submitSmallWork } from './triage/triage.ts';
import type { SizeAssessment } from './triage/size.ts';
import {
  coreRegistration,
  validateTeam,
  RegistrationError,
  unknownRegistrationKeys,
} from './registry/product.ts';
import {
  applyModuleFields,
  COST_PRODUCT_FIELDS,
  presentProduct,
  readFleetConfig,
  startFleet,
  type StartedFleet,
} from '../../harness/fleet.ts';
import { fleetAgents } from '../../harness/registration.ts';
import { unconfiguredRepoCreator } from '../../access/create-repo.ts';
import { unconfiguredFirstCommitWriter } from '../../access/first-commit.ts';
import { unconfiguredRepoVisibility } from '../../access/visibility.ts';
import type { FirstCommitWriter, RepoCreator, RepoVisibilityChecker } from '../../access/interface.ts';
import { AccessLayerError } from '../../access/errors.ts';
import { confirmNewProduct, planNewProduct, repoClaimedText, repoNameProblem, type ConfirmNewProductInput, type NewProductDefaults } from './setup/new-product.ts';
import { type AdminStanding, FactoryAdminCheck } from './admin/fleet-admin.ts';
import {
  MemorySessionStore, actUnder, type PortalSession, SessionSettingsError, type SessionStore, clearSessionCookie, cookieValue, sessionCookie, sessionFromRequest,
  sessionLimitsFromEnv,
} from './session.ts';
import { AI_ACCESS_MS, AI_PAGE_PATH, AiAccessDesk, aiTokenOf, cleanCode, type AiAccess } from './ai-access.ts';
import { MCP_PATH, answerMcp } from './mcp.ts';
import { callAt, missingFields, OPENAPI_PATH, openApi } from './openapi.ts';
import { SignInFolder } from './sign-in-folder.ts';
import { AiRecords } from './ai-records.ts';
import { WHAT } from './ai-what.ts';
import { clientAddress, trustedProxyCount } from './client-address.ts';
import { fleetSteps, productSteps, type Step } from './setup/steps.ts';
import { FleetModels } from './setup/fleet-models.ts';
import { FleetApprovals, type FleetApprovalsView } from './setup/fleet-approvals.ts';
import { FLEET_APPROVALS_PAGE, fleetApprovalsPage } from './ui/fleet-approvals.ts';
import { LOCAL_TIME_SCRIPT, actsForYouLine, askPage, withActsForYou, yourAiPage } from './ui/ai-access.ts';
import { fileInJson, fileTooLarge, MAX_PRD_BODY_BYTES, PrdFileError, prdFiles, type PrdFileNote, type PrdFileSender } from './intake/prd-file.ts';
import { inlineScripts, sameOriginWrite, securityHeaders } from './security-headers.ts';
import {
  FactorySignIn, LOGIN_COOKIE, devTypedLoginFromEnv, factorySignInFromEnv, internalFactoryFetch,
} from './factory-signin.ts';
import { FairUse, FairUseSettingsError, TooManyRequestsError, fairUseFromEnv, type User } from './fair-use.ts';
import { checkRepo, isRepoName } from './setup/repo-check.ts';
import { applyAddonEnv, normalizeBasePath, rewriteDocument, rewriteJson, withBasePath } from './base-path.ts';
import { FactoryGitHubApps } from './github/factory-installations.ts';
import { assertNoSecrets, findSecrets } from './secrets/detect.ts';
import { type AdminSettingsStore, FileAdminSettingsStore, InMemoryAdminSettingsStore } from './admin/store.ts';
import { MemoryFleetSettingsStore, type FleetSettingsStore } from './setup/settings.ts';
import { switchProblem } from '../../thanos/src/switch.ts';
import { ThanosSwitches, ThanosSwitchNotWrittenError } from './setup/thanos-switch.ts';
import { fillSettings, repoCreationRefusal, withFleetDefaults, withoutFleetDefaults } from './admin/schema.ts';
import { configuredAppsText, fleetReadiness, missingFleetSettings, orgAccessNotChecked, setupChoices, type ReadinessItem } from './setup/guided.ts';
import type { FactoryRead } from './setup/factory-prices.ts';
import { keptText } from './secrets/kept.ts';
import { FactoryReadiness } from './setup/factory-readiness.ts';
import { githubWebOrigin } from './setup/github-urls.ts';
import { FleetBudget } from './setup/fleet-budget.ts';
import { ProductLock } from './setup/product-lock.ts';
import { appName, appsOnRepo, connectable, GITHUB_REPO_CALLBACK_PATH, GitHubRepoSetup, listOf, noSignInText, notDone, REPO_RENAMED, REPOS_AT_ONCE, repoSetupPath, type AppsNow, type RepoOnPage, type RepoSetupOutcome, type RepoSetupState, type RepoToCreate, type SignInOffer } from './setup/github-repo-setup.ts';
import { REPO_RULESET, repoFiles } from './setup/repo-files.ts';
import { allowWorkspace, type WorkspaceAnswer } from '../../access/workspace-policy.ts';
import { Deadline, SharedReads } from './setup/shared-reads.ts';
import { GITHUB_APP_CALLBACK_PATH, GITHUB_APP_START_PATH, GITHUB_APPS_PAGE, GitHubAppSetup, manifestPostPage, setupProblemPage } from './setup/github-app-create.ts';
import { REGISTRATION_APP_CALLBACK_PATH, REGISTRATION_APP_START_PATH, RegistrationApp, registrationCreatedPage, registrationPostPage } from './setup/registration-app.ts';
import {
  cloudPrefill, FLEET_TEST_PRODUCT_ID, FLEET_TEST_PRODUCT_NAME, fleetStateDir, fleetTestProductReadiness, productEnvironmentView,
  saveProductEnvironment,
} from './setup/thanos-env.ts';
import { infraMayExist, readInfra, type EnvironmentRecord } from '../../thanos/src/record.ts';
import type { CredentialCheck } from '../../thanos/src/provision.ts';
import type { Exec } from '../../thanos/src/exec.ts';
import { allowSignIn, signInItem, type SignInSetup } from './setup/github-sign-in.ts';
import { KnownFleetStore } from './setup/known-fleet.ts';
import { type KnownPeopleStore, FileKnownPeopleStore, InMemoryKnownPeopleStore } from './setup/known-people.ts';
import { knownFactoryIdentities, unknownTeamIds, unknownTeamIdsMessage } from './setup/team-identities.ts';
import { beforeRepair, repairedLeads, unknownStoredIds } from './setup/team-repair.ts';
import { newProductPlan } from './admin/plan.ts';
import { forbiddenPage, tooManyRequestsPage, withPortalChrome } from './ui/html.ts';
import type { StartCheckModule } from './triage/start.ts';

type CostFn = (...args: never[]) => unknown;

interface ChargeLedgerLike {
  listByCostCenter(costCenter: string): Promise<unknown[]>;
}

interface EstimateStoreLike {
  latest(productId: string): Promise<{ estimateId: string; totalExpectedUsd: number } | null>;
  latestFor(productId: string, phase: number): Promise<unknown>;
}

interface BillingStoreLike {
  getWork(productId: string): Promise<{ productId: string; active: boolean; activatedAt: string | null; lastRefusal: unknown }>;
  putWork(state: { productId: string; active: boolean; activatedAt: string | null; lastRefusal: unknown }): Promise<unknown>;
  getRun(runId: string): Promise<{ runId: string; productId: string; startedAt: string } | null>;
  putRun(run: { runId: string; productId: string; startedAt: string }): Promise<unknown>;
}
import { LocalFlowRunner, neverConfirmed, onboardingOf, type FlowRunner } from './setup/flow-run.ts';
import { RepoOwnership, provenCheck, repoQuestion, sameRepo, type RepoQuestion } from './setup/repo-ownership.ts';
import { maybeOldSkills } from './setup/skill-versions.ts';
import { sdlcConsent, dueLook, nextLook, nextLookText, type SdlcLook } from './setup/sdlc-looks.ts';
import { applyRunState, sdlcLookInput, type FactoryFlowRunner, flowAgentIdFromEnv, goAgainInput, isFactoryFlowRunner, needsOnboardingCheck, onboardingInput } from './setup/factory-flow.ts';
import { GuidedFlowRunner } from './setup/guided-flow.ts';
import { agentIdIsExplicit } from './setup/installed-agent.ts';
import type { RepoVisibility } from '../../access/interface.ts';
import { type FleetAdminSettings } from './admin/schema.ts';
import { checkReady } from './quality/ready.ts';
import { EpicReviewStore } from './quality/epic-reviews.ts';
import { aiMay, matchRoute } from './access-policy.ts';
import { AgentCredentialError, AgentCredentials, agentCredentialsFromEnv } from './agent-credential.ts';
import { AgentAssertions, AgentAssertionSettingsError, agentAssertionsFromEnv, installedFleetAgents, type FleetAgent } from './agent-assertion.ts';
import { AgentRecords } from './setup/agent-records.ts';
import { productCloud } from './setup/shared-env.ts';
import { MapCommentStore, assertCanComment, type CommentTarget } from './maps/comments.ts';
import { listCatalogMaps, targetExists } from './maps/catalog.ts';
import { MapDrawError, skillPageScripts } from './maps/draw.ts';
import { talkPanel, TALK_SCRIPT } from './maps/talk-panel.ts';
import { ChatError, IdeaChats, IdeaChatStore } from './intake/idea-chat.ts';
import { ideaChatView, stepIdeaChat } from './intake/chat-routes.ts';
import { mayRetry, TALK_MESSAGE_LIMIT, talkAnswer, talkFor, talkView } from './intake/map-talk.ts';
import { MAP_PAGE_SCRIPT, mapNotDrawn, mapPage } from './maps/map-page.ts';
import { mapsIndexPage, portalMapForComments, renderPortalMap } from './maps/page.ts';
import { MapRevisionStore } from './maps/revisions.ts';
import { reviseEpicMapFromComments } from './maps/revise.ts';
import { ArchieRevisionStore, epicNumberOfMapId, publicArchieRevision, revisedEpicFor, revisionPending, type ArchieRevisionRecord } from './intake/archie-revisions.ts';
import { revisionPanel } from './maps/revision-panel.ts';
import { MapLockStore, LockError, type MapLock } from './maps/lock.ts';
import { mapApproval } from './maps/approval.ts';
import { goPanel, stopOf, withGoPanel, type MapBlockedView, type MapWatchView } from './maps/go-panel.ts';
import { currentMaps, currentRecords, fromMapOn } from './maps/changed-map.ts';
import { mapProgress, mapTitle, planMap } from './maps/progress.ts';
import { progressPage, progressPanel } from './maps/progress-page.ts';
import { lookForMissed, type Missed } from './fleet/missed-runs.ts';
import { LostWork, type MapFacts, type WakeAnswer, type Wrote } from './fleet/lost-work.ts';
import { FlowHook } from './setup/flow-hook.ts';
import { answerDemos, mayActForTeam, SIGNING_AGENTS } from './maps/progress-routes.ts';
import { MapProgressStore } from './maps/progress-store.ts';
import { changesMap, draftMapId, listProductMaps, resolveProductMap } from './maps/resolve.ts';
import { holdsDecisionAuthority } from './approval/authority.ts';
import { classifyApproval } from './approval/count.ts';

export interface PortalDeps {
  /**
   * The path the portal is served under, for example `/fleet` when the factory hosts it as an add-on service
   * (docs/portal-sign-in.md, "The Portal as a factory add-on service"). Default: none, served from `/`.
   */
  basePath?: string;
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Last resolved settings per product, used when the store is unreachable. */
  lastResolved?: LastResolvedLog;
  /** Listed optional modules. Cost charging runs only when this includes `cost`. Default: none. */
  modules?: string[];
  charges?: ChargeLedgerLike;
  /** Ad hoc small-work requests after triage. Defaults to an in-memory store. */
  smallWork?: InMemorySmallWorkStore;
  /** Repo-to-product lookup used by triage. Defaults to the registry. */
  productLookup?: ProductRegistry;
  /** Instance id of the product recorded when no registered product claims the repo. Default: fallback. */
  fallbackProductId?: string;
  /** Modules loaded at fleet start. Default: none listed, so the cost module stays off. */
  fleet?: StartedFleet;
  /** Creates a brand-new product repo through an app installation token. */
  repoCreator?: RepoCreator;
  /** Writes sdlc.yaml as the first commit on that repo. */
  firstCommit?: FirstCommitWriter;
  /** Records whether Cody and Rev can see the new repo. */
  visibility?: RepoVisibilityChecker;
  /** New-product GitHub defaults. When omitted, saved admin settings are used. */
  newProductDefaults?: () => NewProductDefaults | Promise<NewProductDefaults>;
  sessions?: SessionStore;
  /** Codes and tokens of people's own AIs. Default: a new one. */
  aiAccess?: AiAccessDesk;
  /** What people told their AI to approve. Default: in memory. */
  aiRecords?: AiRecords;
  settings?: FleetSettingsStore;
  fetch?: typeof fetch;
  /** Fleet admin settings store (#64). Default: in memory. */
  adminSettings?: AdminSettingsStore;
  /** Fleet admin check (#64); stub treats the local actor as admin. A real deployment uses its admin list. */
  isAdmin?: (req: IncomingMessage) => boolean;
  /** People who have signed in, offered as picks for team members in guided setup (#103). Default: in memory. */
  knownPeople?: KnownPeopleStore;
  /** The fleet's agents, for people whom the factory does not show them. */
  knownFleet?: KnownFleetStore;
  /** Fleet state directory shared with Thanos and Tessa (#108, #111). Default: BCL_FLEET_STATE_DIR or .bcl-fleet-state/. */
  fleetStateDir?: string;
  /** Credential check used by the readiness list. Default: Thanos's check against the cloud. Tests inject one. */
  thanosCredentialCheck?: (env: EnvironmentRecord) => Promise<CredentialCheck>;
  /** Runs the cloud command line that copies Thanos's setting to a CI/CD job. Tests inject one. */
  thanosExec?: Exec;
  /** Optional start-check modules. Empty means the start check allows a sized request. */
  startCheckModules?: StartCheckModule[];
  /** Per-product deploy freeze. Defaults to an in-memory store with no product frozen. */
  productStartState?: InMemoryProductStartState;
  /** Review rounds started for each product. Defaults to an in-memory store. */
  reviewRounds?: InMemoryReviewRoundStore;
  /** The stories Flo has started for each product. Defaults to an in-memory board. */
  stories?: StoryBoard;
  /** What each finished run cost; with the cost module on, also its charges. Defaults to an in-memory store. */
  runCosts?: RunCostStore;
  /** The fleet's agents on the factory, whose costs are read there, and the folder that keeps the runs not settled yet. */
  factoryCosts?: { agents: ReadonlyMap<string, CostAgent>; dir?: string; now?: () => number };
  billing?: BillingStoreLike;
  estimates?: EstimateStoreLike;
  factory?: unknown;
  roleAgents?: unknown;
  /** Starts a Flo run with the signed-in person's authorization. The portal never creates repos. */
  flowRunner?: FlowRunner;
  /** Codes that prove a repo is a product team's (setup/repo-ownership.ts). Kept in the data folder by the running portal. */
  repoOwnership?: RepoOwnership;
  /**
   * Factory API URL used to start Flo (docs/flow-handoff.md). Default: the sign-in factory, else
   * PORTAL_FACTORY_URL. When a factory is known and no flowRunner is injected, the factory runner is the default.
   */
  factoryUrl?: string;
  approvals?: InMemoryApprovalStore;
  grooming?: GroomingWorkspace;
  intake?: ArchieIntakeStore;
  drafts?: DraftStore;
  /** Archie runs started by submitted PRDs (docs/archie-intent-map.md). */
  archieRuns?: ArchieRunStore;
  /** The background Intent Map updater started by the process entrypoint (portal/src/intake/intent-map-updater.ts). */
  intentMapUpdater?: IntentMapUpdater;
  /** Starts Archie in the factory for a submitted PRD. Default: the factory runner when a factory is known. */
  archieRunner?: FactoryArchieRunner;
  /** Revision requests started by "Send comments to Archie" (docs/archie-intent-map.md, section 6). */
  archieRevisions?: ArchieRevisionStore;
  /** The chats about an idea (intake/idea-chat.ts). */
  ideaChats?: IdeaChatStore;
  /** Starts with no certain outcome (docs/flow-handoff.md, section 6). */
  startAttempts?: StartAttempts;
  /** Background run checks (section 7). They run while the portal listens. */
  runChecks?: ReconcilerSettings & { onAlert?: (alert: RaisedAlert) => void; clock?: ReconcilerClock };
  /** Where lost work and the secret of Flo's webhook are kept (fleet/lost-work.ts, setup/flow-hook.ts). Default: in memory. */
  lostWorkDir?: string;
  comments?: MapCommentStore;
  revisions?: MapRevisionStore;
  locks?: MapLockStore;
  mapProgress?: MapProgressStore;
  /** Service credentials the fleet's agents call the portal with. Default: none, so no agent is let in. */
  agentCredentials?: AgentCredentials;
  /** On a portal that runs as a factory add-on: how the factory says which agent is calling. Shared tokens then count for nothing. */
  agentAssertions?: AgentAssertions | null;
  /** Rev's recorded epic reviews, read by the Ready check. Default: in memory. */
  epicReviews?: EpicReviewStore;
  /** Where request and error entries go. Default: nowhere. The process entrypoint writes them to standard error. */
  log?: (entry: LogEntry) => void;
  /** How much one person or agent may ask (fair-use.ts). Default: the usual limits. Null: no limits. */
  fairUse?: FairUse | null;
  /** How long a setup page waits for everything it asks, in milliseconds. */
  setupLimitMs?: number;
  /** The portal's add-on name on the factory. Default: ADDON_NAME, which the factory sets. */
  addonName?: string;
  /** The pause before a busy factory is asked again (setup/github-repo-setup.ts). */
  busyPauseMs?: number;
  /** How long any other page waits for the factory to say how a run is going, in milliseconds. */
  pageWaitMs?: number;
  /** Whether the portal can take work, for /readyz. Default: always. */
  ready?: () => boolean | Promise<boolean>;
  /** Factory sign-in (#104). Default: none. The process entrypoint sets it from PORTAL_FACTORY_URL and PORTAL_PUBLIC_URL. */
  factorySignIn?: FactorySignIn | null;
  /**
   * The portal's public URL with its base path, such as https://factory.example/fleet, for GitHub to send the fleet
   * admin back to (guided setup step d8). Default: the factory sign-in's, else PORTAL_PUBLIC_URL.
   */
  publicUrl?: string;
  /**
   * Development typed-name sign-in (#104). Off unless true. Default: on only inside the Node test runner.
   * The process entrypoint sets it from PORTAL_DEV_TYPED_LOGIN, and never when PORTAL_FACTORY_URL is set.
   */
  devTypedLogin?: boolean;
}
/** The map, the epics and the stories that an agent's request names. */
function storiesIn(said: unknown): { map?: string; epics: number[]; stories: unknown[] } {
  const b = (said && typeof said === 'object' ? said : {}) as { map?: unknown; story?: unknown; stories?: unknown };
  const list = [b.story, ...(Array.isArray(b.stories) ? b.stories : [])];
  const part = (s: unknown) => (s && typeof s === 'object' ? s : {}) as { story?: unknown; markdown?: unknown; header?: { epic?: unknown } };
  // The Ready check is asked with the text of an issue, whose header names its epic.
  const epic = (s: unknown) => Number(/(\d+)["']?\s*$/.exec(String(part(s).header?.epic ?? /^epic:.*$/m.exec(String(part(s).markdown ?? '').slice(0, 4_000))?.[0] ?? ''))?.[1]);
  return { ...(typeof b.map === 'string' ? { map: b.map } : {}), epics: list.map(epic).filter(Boolean), stories: list.map((s) => part(s).story ?? s) };
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');
const MODULE_OFF: StartedFleet = {
  modules: new Map(),
  moduleNames: [],
  costEnabled: false,
  contributedAgents: [],
  config: { modules: [] },
};

const SETTINGS = readFileSync(new URL('./ui/quality-settings.html', import.meta.url), 'utf8');
const COST_FIELDS_HTML = `    <label>Cost center <small>(optional; cost module)</small> <input name="costCenter"></label>
    <label>Cost center owner <small>(optional; same as PM auto-approves billing when the cost module is on)</small> <input name="costCenterOwner"></label>
    <label>Biller <small>(optional; cost module)</small> <input name="biller"></label>
`;

function registrationForm(fleet: StartedFleet, factoryIdentity?: string): string {
  const page = FORM.replace('<!--COST_FIELDS-->', fleet.costEnabled ? COST_FIELDS_HTML : '');
  if (factoryIdentity === undefined) return page.replace('<!--IDENTITY_NOTE-->', '');
  const esc = (v: string) => v.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
  const note = factoryIdentity
    ? `<p class="identity-note">The tech lead and product manager are factory identities (for example <code>user:dale.sackrider</code>), not typed names. You are signed in as <code>${esc(factoryIdentity)}</code>.</p>`
    : '<p class="identity-note">The tech lead and product manager are factory identities (for example <code>user:dale.sackrider</code>), not typed names. <a href="/auth/login?returnTo=/">Sign in</a> to register a product.</p>';
  return page.replace('<!--IDENTITY_NOTE-->', note)
    .replace('(GitHub login or directory id)', '(factory identity)')
    .replace('<!--PM_HINT-->', '(factory identity)');
}
/** How an AI works here, for one that has only the portal's address. */
const AI_GUIDE = 'https://github.com/BeerCanLabs/bcl-fleet/blob/main/AGENTS.md';
const LOGIN = readFileSync(new URL('./ui/login.html', import.meta.url), 'utf8');
const SETUP = readFileSync(new URL('./ui/setup.html', import.meta.url), 'utf8');
const FLOW_CLIENT = readFileSync(new URL('./ui/flow-client.js', import.meta.url), 'utf8');
const PAGE_SCRIPTS = new Map(['new-product.js', 'next-box.js'].map((name) => [`/ui/${name}`, readFileSync(new URL(`./ui/${name}`, import.meta.url), 'utf8')]));
const FLOW_MASCOT = readFileSync(new URL('./ui/flow-mascot.webp', import.meta.url));

const HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const SCOPE_RE = /^[a-z0-9][a-z0-9-]*$/;
const GITHUB_ORG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;


/** The largest request body the portal reads. */
const MAX_BODY_BYTES = 512_000;

/** A body that was read before its handler, for a call of a person's AI. */
const readBodies = new WeakMap<IncomingMessage, string>();

/** Requests that may bring a PRD as a file, so a larger body. Put here only once it is known that the person may send one. */
const fileRequests = new WeakSet<IncomingMessage>();

async function rawBytes(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const most = fileRequests.has(req) ? MAX_PRD_BODY_BYTES : MAX_BODY_BYTES;
  let size = 0;
  let tooLarge = false;
  // A body over the limit is read to its end and thrown away, so the 413 answer reaches the client
  // instead of the connection being reset while the client is still sending.
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > most) { tooLarge = true; chunks.length = 0; continue; }
    chunks.push(c as Buffer);
  }
  if (tooLarge) throw fileRequests.has(req) ? fileTooLarge() : new RequestBodyTooLargeError();
  return Buffer.concat(chunks);
}

async function rawBody(req: IncomingMessage): Promise<string> {
  return readBodies.get(req) ?? (await rawBytes(req)).toString('utf8');
}

/** A body that is not valid JSON on a route that reads JSON: refused with 400, not a server error. */
class RequestBodyError extends Error {
  readonly code = 'request_body_invalid';
  constructor() { super('the request body must be JSON'); }
}

/** The person left the product's team while their change waited: the same answer as for anyone else outside it. */
class NotOnTeamError extends Error {}

/** A body over the portal's body limit: refused with 413, not a server error. */
class RequestBodyTooLargeError extends Error {
  readonly code = 'request_body_too_large';
  constructor() { super('the request body is too large (limit 512 KB)'); }
}

/** JSON `null`, a JSON array, or a primitive JSON value (string, number, boolean) where a route reads a JSON object: refused with 400, not a server error. */
class RequestBodyNotObjectError extends Error {
  readonly code = 'request_body_not_object';
  constructor() { super('the request body must be a JSON object'); }
}

/** The deepest nesting the portal reads. Every body it knows is far flatter; a deeper one could exhaust the stack. */
const MAX_BODY_DEPTH = 64;

/** A JSON body nested deeper than the portal reads: refused with 400, not a server error. */
class RequestBodyTooDeepError extends Error {
  readonly code = 'request_body_too_deep';
  constructor() { super(`the request body nests more than ${MAX_BODY_DEPTH} levels`); }
}

function assertBodyDepth(text: string): void {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++; // a backslash and the character it escapes
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) { if (++depth > MAX_BODY_DEPTH) throw new RequestBodyTooDeepError(); }
    else if (c === 0x7d || c === 0x5d) depth--;
  }
}

function parseJsonBody(text: string): unknown {
  assertBodyDepth(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) throw new RequestBodyError();
    throw err;
  }
  // An empty body never reaches here: body() reads it as an empty object.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new RequestBodyNotObjectError();
  return value;
}

const jsonBody = (req: IncomingMessage) => body(req);
async function body(req: IncomingMessage): Promise<unknown> {
  const text = await rawBody(req);
  return text ? parseJsonBody(text) : {};
}


/** The base path of the portal that answers, for an answer that is compressed before `withBasePath` could add it. */
const basePaths = new WeakMap<ServerResponse, string>();
/** Smaller than one network packet, a compressed answer arrives no sooner. */
const MIN_GZIP_JSON_BYTES = 1_400;

function send(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) {
  status = sentStatus(status);
  const type = { 'content-type': 'application/json', ...headers };
  const text = JSON.stringify(data);
  if (text === undefined || text.length < MIN_GZIP_JSON_BYTES || headers['set-cookie']) {
    res.writeHead(status, type);
    return res.end(text);
  }
  const vary = { ...type, vary: 'accept-encoding' };
  if (!acceptsGzip(res.req)) {
    res.writeHead(status, vary);
    return res.end(text);
  }
  res.writeHead(status, { ...vary, 'content-encoding': 'gzip' });
  res.end(gzipSync(rewriteJson(text, basePaths.get(res) ?? ''), { level: 1 })); // the fastest level: a list can be a megabyte
}

function sendHtml(res: ServerResponse, status: number, page: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(sentStatus(status), { 'content-type': 'text/html; charset=utf-8', ...headers });
  res.end(page);
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(303, { location, ...headers });
  res.end();
}

function errorBody(err: unknown) {
  const e = err as { code?: string; errors?: string[]; message?: string; report?: unknown };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'], ...(e.report ? { report: e.report } : {}) };
}

/**
 * A file system error from Node, such as EACCES or EISDIR, carries the operating system's message, which names the
 * file path on disk. The portal answers it with a plain message that names no path
 * (docs/guided-setup.md, "A portal error when the data folder cannot be written or read leaves out the file path").
 * A write is a write, rename, mkdir or unlink, an open of a temporary file (*.tmp) or the lock file, or an open
 * from a direct write (writeDataFileSync, which marks the error it throws).
 */
function dataFolderError(err: unknown): { error: string; errors: string[] } | null {
  const e = err as { code?: unknown; path?: unknown; dest?: unknown; syscall?: unknown };
  if (!e || typeof e !== 'object' || typeof e.syscall !== 'string' || typeof e.code !== 'string' || !/^E[A-Z]+$/.test(e.code)) return null;
  const paths = [e.path, e.dest].filter((p): p is string => typeof p === 'string');
  const write = /^(write|rename|mkdir|unlink|rm|rmdir|copyfile|truncate|appendFile)/.test(e.syscall)
    || (e.syscall === 'open' && paths.some((p) => /\.tmp$|\.lock$/.test(p)))
    || isDataFolderWrite(err);
  return write
    ? { error: 'data_folder_unwritable', errors: ['a file in the data folder could not be written, so the change was not recorded. Check that the data folder can be written, then try again.'] }
    : { error: 'data_folder_unreadable', errors: ['a file in the data folder could not be read. Check that the data folder can be read, then try again.'] };
}

function costNs(fleet: StartedFleet): Record<string, unknown> | null {
  if (!fleet.costEnabled) return null;
  return fleet.modules.get('cost') ?? null;
}

function costFn(ns: Record<string, unknown>, name: string): CostFn {
  const fn = ns[name];
  if (typeof fn !== 'function') throw new Error(`module "cost" must export ${name}`);
  return fn as CostFn;
}

function costCtor<T>(ns: Record<string, unknown>, name: string): new () => T {
  const ctor = ns[name];
  if (typeof ctor !== 'function') throw new Error(`module "cost" must export ${name}`);
  return ctor as new () => T;
}

class ModuleOffWork {
  private work = new Map<string, { productId: string; active: boolean; activatedAt: string | null; lastRefusal: null }>();
  private runs = new Map<string, { runId: string; productId: string; startedAt: string }>();

  activate(productId: string) {
    const state = { productId, active: true, activatedAt: new Date().toISOString(), lastRefusal: null };
    this.work.set(productId, state);
    return state;
  }

  start(runId: string, productId: string) {
    const existing = this.runs.get(runId);
    if (existing) return existing;
    const run = { runId, productId, startedAt: new Date().toISOString() };
    this.runs.set(runId, run);
    if (!this.work.get(productId)?.active) this.activate(productId);
    return run;
  }
}

/**
 * Whether the portal's public URL can be GitHub's way back (map demo d8): https (http only on this machine), no
 * credentials, query or fragment, and ending with the base path when one is set.
 */
function usablePublicBase(publicBase: string, basePath: string): boolean {
  let u: URL;
  try { u = new URL(publicBase); } catch { return false; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) return false;
  if (u.username || u.password || u.search || u.hash) return false;
  const path = u.pathname.replace(/\/+$/, '');
  return !basePath || path === basePath || path.endsWith(basePath);
}

function originOrNone(raw: string): string {
  try { return new URL(raw).origin; } catch { return ''; }
}

function safeReturnTo(value: string | null): string {
  // Same-portal paths only. Browsers treat "\" like "/" and drop tabs and newlines, so "/\\evil.example"
  // or "/<tab>/evil.example" would otherwise leave the portal (open redirect).
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/ui/setup';
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return '/ui/setup';
  try {
    const base = 'http://portal.local';
    const u = new URL(value, base);
    if (u.origin !== base) return '/ui/setup';
    return u.pathname + u.search + u.hash;
  } catch {
    return '/ui/setup';
  }
}
/** How often the factory is asked whether the person an AI acts for still is who they were. Decisions always ask. */
const AI_CHECK_MS = 5 * 60_000;
/** A sign-in was ended, and its file is still in the data folder. */
const NOT_DELETED = 'It has ended, and this portal does not accept it any more. But its file in the portal\'s data folder could not be deleted, so it could work again after a restart of the portal. The portal tries again every minute. Tell a fleet admin: the folder "sign-ins" has to be writable.';
const ADMIN_NOT_KNOWN = 'The Agent Factory could not be asked whether you are a fleet admin, so nothing was done. It may be restarting. Try again in a moment.';
const AI_ENDED = { error: 'ai_access_ended', errors: ['This access has ended, or the portal does not know this token. Ask the person whether you may sign in again, then start with POST /api/ai/sign-in.'] };
/** Every JSON answer to somebody who is not signed in. An AI that has only the portal's address learns from it how to go on. */
const SIGN_IN_FIRST = {
  error: 'unauthorized', message: 'sign in required',
  ai: { sign_in: 'POST /api/ai/sign-in', guide: AI_GUIDE, hint: 'Are you an AI that a person asked to work here? Send {"name": "<what you are called>"} to sign_in, below the portal\'s address. The guide says the rest.' },
};
/** What a product team can say about the product's repo. */
const REPO_ACTIONS: readonly string[] = ['code', 'check', 'rename', 'other-repo', 'drop-repo', 'retry', 'leave'];
const AI_TOKEN_ANSWERS: Record<string, string> = {
  authorization_pending: 'The person has not decided yet. Ask again after the interval.',
  slow_down: 'You ask too often. Wait for the interval, then ask again.',
  access_denied: 'The person refused, or ended this. Do not ask again unless they tell you to.',
  expired_token: 'This code ran out, was used, or is not known. Start again with POST /api/ai/sign-in.',
};
/** The first `<...>` that nobody filled in, in a body as the list of what is left gives it. */
function leftOpen(v: unknown): string | undefined {
  if (typeof v === 'string') return /^<[^<>]+>$/.test(v.trim()) ? v.trim() : undefined;
  if (!v || typeof v !== 'object') return undefined;
  for (const x of Object.values(v)) { const found = leftOpen(x); if (found) return found; }
  return undefined;
}
/** What an AI and its person see of an access. Never a token. */
const aiView = (a: AiAccess) => ({ id: a.id, person: a.person, name: a.name, started_at: new Date(a.startedAt).toISOString(), ends_at: new Date(a.endsAt).toISOString() });
/** How long a setup page waits for everything it asks. */
const SETUP_LIMIT_MS = 8_000;
/** How long any other page waits for the factory to say how a run is going. */
const PAGE_WAIT_MS = 2_500;
const MIN_GZIP_CHARS = 4_000;
function acceptsGzip(req: IncomingMessage): boolean {
  return /\bgzip\b(?!\s*;\s*q=0(?:\.0*)?(?:,|$))/.test(String(req.headers['accept-encoding'] ?? ''));
}

/** Where a person who must sign in first comes back to, and whether they get the sign-in page rather than JSON. */
function signInReturn(url: URL, req: IncomingMessage): { to: string; page: boolean } {
  if (url.pathname === '/') return { to: '/ui/setup', page: true };
  if ([GITHUB_APP_START_PATH, GITHUB_APP_CALLBACK_PATH, REGISTRATION_APP_START_PATH, REGISTRATION_APP_CALLBACK_PATH].includes(url.pathname)) return { to: GITHUB_APPS_PAGE, page: true };
  // GitHub's one-time code does not go into a link; the person starts again from the product.
  if (url.pathname === GITHUB_REPO_CALLBACK_PATH) return { to: '/ui/products', page: true };
  // The map page's own form posts the go to the API; the person returns to the map.
  const go = /^\/api\/products\/([^/]+)\/maps\/([^/]+)\/go$/.exec(url.pathname);
  if (go && isForm(req)) return { to: `/ui/products/${go[1]}/maps/${go[2]}`, page: true };
  return { to: url.pathname + url.search, page: false };
}
const SIGNOUT_FORM = '<form method="post" action="/auth/logout" style="display:inline;margin-left:.6rem"><button type="submit" style="background:none;border:1px solid rgba(56,189,248,.35);color:inherit;border-radius:8px;padding:2px 10px;font:inherit;cursor:pointer">Sign out</button></form>';

function loginPage(
  returnTo: string,
  opts: { factory: boolean; typed: boolean; error?: string },
): string {
  const to = encodeURIComponent(safeReturnTo(returnTo));
  const parts: string[] = [];
  if (opts.factory) {
    parts.push(`<div class="card"><p>Use your Agent Factory account. The factory checks who you are.</p><a class="btn" href="/auth/factory/start?returnTo=${to}">Sign in with the Agent Factory</a></div>`);
  }
  if (opts.typed) {
    parts.push(`<form class="card" method="post" action="/auth/login">
      <input type="hidden" name="returnTo" value="${escapeHtml(safeReturnTo(returnTo))}">
      <p class="sub">Development sign-in: type a name. Not available on a deployed portal.</p>
      <label>Your name <input name="principal" required maxlength="100" autocomplete="username"></label>
      <button type="submit">Sign in</button>
    </form>`);
  }
  if (!opts.factory && !opts.typed) {
    parts.push('<div class="card"><p>Sign-in is not configured on this portal. Whoever deployed it needs to set the factory URL and the portal URL.</p></div>');
  }
  const error = opts.error ? `<p class="error" role="alert">${escapeHtml(opts.error)}</p>` : '';
  return LOGIN.replaceAll('{{AI_GUIDE}}', AI_GUIDE).replace('<!--ERROR-->', error).replace('<!--SIGNIN-->', parts.join('\n    '));
}

/** The scripts in the portal's own pages. The browser runs only these (security-headers.ts). */
let ownScripts: string[] | undefined;
function portalScripts(): string[] {
  if (ownScripts) return ownScripts;
  // Every page the intent map skill draws carries the same two scripts, the skill's and the portal's. A map drawn in the
  // earlier design carries another, which any map shows. They are read once.
  const map = listCatalogMaps()[0];
  ownScripts = [FORM, SETTINGS, SETUP, LOGIN, manifestPostPage({ action: '', manifest: {}, name: '' }), progressPage({ productId: '', productName: '', mapId: '', title: '', onTeam: false }), ...(map ? [renderMapHtml(map.data)] : [])].flatMap(inlineScripts).concat(MAP_PAGE_SCRIPT, TALK_SCRIPT, LOCAL_TIME_SCRIPT);
  return ownScripts;
}

const teamsNoticeHtml = (text: string, link: string): string =>
  `<div class="alert" role="alert" style="margin:0;padding:.7rem 1rem;background:#4a2a22;color:#fff;border-bottom:1px solid #b45f3c">${escapeHtml(text)} <a href="/ui/setup?teams=1" style="color:#7ff0de">${link}</a></div>`;
const pausedNoticeHtml = (since: string): string => teamsNoticeHtml(`New products are paused since ${since.slice(0, 16).replace('T', ' ')} UTC, because more were added in 24 hours than is normal. Products that are there go on.`, 'Look, and switch new products on again');
const MEMORY_NOTICE = teamsNoticeHtml('Flo and Archie can remember each product from now on: the work that began without a team has ended.', 'Press Approve once more to switch it on');

/** Puts a notice below a page's header. */
function withNotice(page: string, notice: string): string {
  const end = notice ? page.indexOf('</header>') : -1;
  return end < 0 ? page : page.slice(0, end + 9) + notice + page.slice(end + 9);
}

/** Adds a Sign out button after the signed-in person in a page header. */
function withSignOut(page: string, principal: string): string {
  const end = page.indexOf('</header>');
  if (end < 0 || page.includes('action="/auth/logout"')) return page;
  const header = page.slice(0, end);
  const who = /<span class="who"/.test(header) ? '' : `<span class="who">${escapeHtml(principal)}</span>`;
  return `${header}${who}${SIGNOUT_FORM}${page.slice(end)}`;
}

function mapLinks(productId: string, draft: DraftRevision, kind: 'initiative' | 'epic'): PageLinks {
  if (kind === 'initiative' && draft.initiative) {
    const epicHrefs: Record<string, string> = {};
    for (const epic of draft.initiative.epics) {
      if (!draft.maps.some((m) => m.epicNumber === epic.number)) continue;
      epicHrefs[epic.id] = `/ui/products/${productId}/drafts/maps/epic-${epic.number}`;
    }
    return { epicHrefs };
  }
  if (draft.initiative) {
    return {
      initiativeHref: `/ui/products/${productId}/drafts/maps/initiative`,
      initiativeTitle: draft.initiative.initiative.title,
    };
  }
  return {};
}

function publishAfterSubmit(opts: {
  intake: ArchieIntakeStore;
  drafts: DraftStore;
  revisions?: MapRevisionStore;
  productId: string;
  productName: string;
  actor: string;
  prd: string;
  file?: PrdFileNote;
}): { session: ReturnType<ArchieIntakeStore['open']>; draft: DraftRevision } {
  const opened = opts.intake.open({
    productId: opts.productId,
    productName: opts.productName,
    actor: opts.actor,
    prd: opts.prd,
    file: opts.file,
  });
  try {
    const draft = opts.drafts.publish({
      productId: opts.productId,
      sessionId: opened.id,
      actor: opts.actor,
      prd: opened.prd,
    });
    const session = opts.intake.attachDraft(opened.id, {
      revision: draft.revision,
      epicCount: draft.epics.length,
      hasInitiative: Boolean(draft.initiative),
    }) ?? opened;
    if (opts.revisions) {
      for (const map of draft.maps) {
        opts.revisions.seed({
          productId: opts.productId,
          mapId: `epic-${map.epicNumber}`,
          data: map.json,
          summary: [`Local stand-in published draft epic map revision ${draft.revision}.`],
        });
      }
    }
    return { session, draft };
  } catch (err) {
    opts.intake.drop(opened.id);
    throw err;
  }
}

/** A title for a PRD: its structured title, else its first heading, else its first line. */
function prdTitleOf(prd: string): string {
  try {
    return parsePrd(prd).title;
  } catch { /* plain-language PRD */ }
  const heading = prd.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').replace(/^PRD:\s*/i, '').trim()).find(Boolean);
  return (heading ?? 'PRD').slice(0, 120);
}

function archieReplyText(run: ArchieRunRecord, productId: string): string {
  const notStarted = run.runner === 'factory' && !run.runId && run.state === 'failed';
  const head = run.runner === 'factory'
    ? (notStarted ? 'The Product Portal could not hand your PRD to Archie in the factory.' : 'The Product Portal handed your PRD to Archie in the factory.')
    : 'Local stand-in: no factory is configured, so the portal drafted this map itself.';
  const lines = [head, run.progress];
  if (run.failure && !run.progress.includes(run.failure)) lines.push(run.failure);
  if (run.state === 'failed' && run.runner === 'factory') lines.push('No map was published. Go back to the product page to submit the PRD again.');
  return lines.join(' ');
}

/**
 * Refresh an unfinished factory run of Archie and, when it finished, store Archie's intent map as a draft
 * revision the owner can review (docs/archie-intent-map.md, section 3).
 */
/** Refreshes in progress, per Archie session, so simultaneous reads store a finished run once. */
const archieRefreshInFlight = new Map<string, Promise<ArchieRunRecord>>();

async function refreshArchieRun(opts: Parameters<typeof refreshArchieRunOnce>[0]): Promise<ArchieRunRecord> {
  const key = opts.run.sessionId;
  const earlier = archieRefreshInFlight.get(key);
  const run = earlier ? await earlier.catch(() => opts.run) : opts.run;
  // Re-read the stored record: an earlier refresh may have finished it.
  const stored = opts.runs.get(key) ?? run;
  const job = refreshArchieRunOnce({ ...opts, run: stored });
  archieRefreshInFlight.set(key, job);
  try {
    return await job;
  } finally {
    if (archieRefreshInFlight.get(key) === job) archieRefreshInFlight.delete(key);
  }
}

async function refreshArchieRunOnce(opts: {
  run: ArchieRunRecord;
  runner: FactoryArchieRunner | null;
  auth: FlowRunAuthorization;
  intake: ArchieIntakeStore;
  drafts: DraftStore;
  runs: ArchieRunStore;
  revisions: MapRevisionStore;
  locks: MapLockStore;
  productName: string;
  /** A page view: what it learns about a run that is still going is noted, not stored. */
  view?: boolean;
  /** The portal starts him again by itself after a run that failed (intake/again.ts). */
  again: boolean;
}): Promise<ArchieRunRecord> {
  if (opts.run.runner !== 'factory' || !opts.runner) return opts.run;
  if (waitsForStart(opts.run)) return opts.again ? opts.run : opts.runs.put(notAgain(opts.run));
  if (!isUnfinished(opts.run.state) && opts.run.state !== 'unknown') return opts.run;
  const seen = await opts.runner.watchRun(opts.run, opts.auth);
  const run = seen.run;
  const read = seen.read;
  if (!seen.finished || !read?.ok) {
    if (run === opts.run) return run;
    const note = Boolean(opts.view) && !viewStores(opts.run, run);
    const saved = note ? opts.runs.note(run) : opts.runs.put(run);
    opts.intake.setArchieReply(run.sessionId, archieReplyText(saved, run.productId), { note });
    return saved;
  }
  const id = run.runId;
  let next: ArchieRunRecord = run;
  let wrong = '';
  if (read.state === 'DONE') {
    try {
      const approved = opts.locks.list(run.productId).flatMap((l) => {
        const n = epicNumberOfMapId(l.mapId);
        const data = opts.revisions.stored(run.productId, l.mapId).find((r) => r.revision === l.revision)?.data;
        return n === null || l.mapId !== draftMapId(n) || !data ? [] : [{ epicNumber: n, json: data as Record<string, unknown>, data, ...(l.epicIssue === undefined ? {} : { epicIssue: l.epicIssue }) }];
      });
      const map = intentMapFromResult(read.result, {
        maps: [
          ...approved.map((a) => ({ n: a.epicNumber, epicId: epicIdOf(a.json), issue: epicNumberIn(a.json), approved: saidBy(a.json), approvedFor: approvalIsFor(approved, a) })),
          ...(opts.drafts.current(run.productId)?.maps ?? []).filter((m) => !approved.some((a) => a.epicNumber === m.epicNumber)).map((m) => ({ n: m.epicNumber, epicId: epicIdOf(m.json), issue: epicNumberIn(m.json), approved: null })),
        ],
        used: (n) => opts.revisions.has(run.productId, draftMapId(n)) || opts.locks.isLocked(run.productId, draftMapId(n)),
      });
      const ids = [...map.epics.map((e) => e.mapId), ...(map.initiative ? ['initiative'] : [])];
      if (ids.length && ids.every((mapId) => opts.locks.isLocked(run.productId, mapId))) {
        // Every map in Archie's intent map is locked by approval: publish no new draft revision.
        const saved = opts.runs.put({
          ...run,
          state: 'succeeded',
          progress: 'Archie finished in the factory (run ' + id + '). ' + ids.join(', ') + ' ' + (ids.length === 1 ? 'is' : 'are') +
            ' locked by approval, so no new draft revision was published and the approved revision is unchanged.',
        });
        opts.intake.setArchieReply(run.sessionId, archieReplyText(saved, run.productId));
        return saved;
      }
      const session = opts.intake.get(run.sessionId);
      // The same PRD submitted twice at once shares one run: its maps are stored once.
      const stored = opts.drafts.history(run.productId).some((d) => d.archieRunId === id);
      const draft = opts.drafts.publishFromArchie({
        productId: run.productId,
        sessionId: run.sessionId,
        actor: run.submittedBy,
        prdTitle: prdTitleOf(session?.prd ?? ''),
        runId: id,
        initiative: map.initiative,
        epics: map.epics.map((e) => ({ epicNumber: e.epicNumber, json: e.json })),
        links: map.links,
        approved: approved.map((a) => ({ epicNumber: a.epicNumber, json: a.json })),
      });
      const locked: string[] = [];
      const store = (mapId: string, data: unknown) => {
        if (stored) return;
        if (opts.locks.isLocked(run.productId, mapId)) { locked.push(mapId); return; }
        opts.revisions.record({
          productId: run.productId,
          mapId,
          data,
          summary: ['Archie published draft revision ' + draft.revision + ' from the factory (run ' + id + ').'],
          publishedBy: 'archie',
        });
      };
      for (const e of map.epics) store(e.mapId, e.json);
      if (map.initiative) store('initiative', map.initiative);
      const count = map.epics.length;
      const what = map.initiative
        ? 'an initiative map with ' + count + ' epic map' + (count === 1 ? '' : 's')
        : count + ' epic map' + (count === 1 ? '' : 's');
      const lockNote = locked.length ? ' ' + locked.join(', ') + ' ' + (locked.length === 1 ? 'is' : 'are') + ' locked by approval, so the approved revision is unchanged.' : '';
      const now = listProductMaps(run.productId, opts.drafts);
      const changes = map.epics.filter((e) => !opts.locks.isLocked(run.productId, e.mapId)).flatMap((e) => {
        const of = changesMap(e.mapId, now, opts.locks.list(run.productId));
        return of ? [' ' + e.mapId + ' is a proposed change to ' + of + ', which stays as the team approved it.'] : [];
      }).join('');
      next = {
        ...run,
        state: 'succeeded',
        draftRevision: draft.revision,
        progress: 'Archie finished in the factory (run ' + id + ') and published draft revision ' + draft.revision + ': ' + what + '.' + lockNote + changes,
      };
    } catch (err) {
      const reason = err instanceof IntentMapResultError || err instanceof DraftError
        ? (err instanceof IntentMapResultError ? err.reason : err.errors.join('; '))
        : 'the result could not be read';
      if (err instanceof IntentMapResultError || err instanceof DraftError) wrong = reason;
      next = {
        ...run,
        state: 'failed',
        progress: 'Archie\'s run ' + id + ' finished without a valid intent map: ' + reason + '.',
        failure: 'Archie\'s run ' + id + ' finished without a valid intent map: ' + reason + '.' + (run.skillsUnread && err instanceof IntentMapResultError ? maybeOldSkills('archie', 'Archie') : ''),
      };
    }
  } else if (ARCHIE_END_FAILED.has(read.state)) {
    const err = read.error ? ' ' + read.error.replace(/[.]?$/, '.') : '';
    next = { ...run, state: 'failed', progress: 'Archie\'s run ' + id + ' in the factory ended ' + read.state + '.' + err, failure: 'Archie\'s run ' + id + ' in the factory ended ' + read.state + '.' + err };
    wrong = endedBadly(read.state, err);
  }
  if (wrong) next = orAgain(next, wrong, opts.again);
  // A page view asks how the run is going; an answer that says nothing new writes nothing.
  if (isDeepStrictEqual(next, run)) return run;
  const saved = opts.runs.put(next);
  opts.intake.setArchieReply(run.sessionId, archieReplyText(saved, run.productId));
  return saved;
}

/** Why he is started again after a run with this end. Not after one that a person ended, or that a start cannot change. */
const endedBadly = (state: string, why: string): string => (['FAILED', 'TIMED_OUT', 'HEARTBEAT_LOST'].includes(state) ? `the run ended ${state}.${why}` : '');

const NEW_IDEA = 'The team started a new idea.';
/** A new start was due, and is not made: a person has to ask for it. */
function notAgain<T extends ArchieRunRecord | ArchieRevisionRecord>(run: T, why = ''): T {
  const { again, ...rest } = run;
  const text = `Archie did not get it done: ${again!.wrong.replace(/[.]?$/, '.')}${why ? ` ${why}` : ''}`;
  return { ...rest, state: 'failed', progress: text, failure: text } as unknown as T;
}

/** Refresh one unfinished revision request; when Archie finished, store the revised map (section 6). */
const archieRevisionRefreshInFlight = new Map<string, Promise<ArchieRevisionRecord>>();

async function refreshArchieRevision(opts: {
  record: ArchieRevisionRecord;
  runner: FactoryArchieRunner | null;
  auth: FlowRunAuthorization;
  store: ArchieRevisionStore;
  revisions: MapRevisionStore;
  locks: MapLockStore;
  comments: MapCommentStore;
  view?: boolean;
  again: boolean;
}): Promise<ArchieRevisionRecord> {
  const earlier = archieRevisionRefreshInFlight.get(opts.record.id);
  if (earlier) await earlier.catch(() => null);
  const record = opts.store.get(opts.record.id) ?? opts.record;
  const job = refreshArchieRevisionOnce({ ...opts, record });
  archieRevisionRefreshInFlight.set(record.id, job);
  try {
    return await job;
  } finally {
    if (archieRevisionRefreshInFlight.get(record.id) === job) archieRevisionRefreshInFlight.delete(record.id);
  }
}

async function refreshArchieRevisionOnce(opts: {
  record: ArchieRevisionRecord;
  runner: FactoryArchieRunner | null;
  auth: FlowRunAuthorization;
  store: ArchieRevisionStore;
  revisions: MapRevisionStore;
  locks: MapLockStore;
  comments: MapCommentStore;
  /** As for refreshArchieRun. */
  view?: boolean;
  again: boolean;
}): Promise<ArchieRevisionRecord> {
  if (!opts.runner || (!revisionPending(opts.record) && opts.record.state !== 'unknown')) return opts.record;
  if (waitsForStart(opts.record)) return opts.again ? opts.record : opts.store.put(notAgain(opts.record));
  const seen = await opts.runner.watchRun(opts.record, opts.auth);
  const record = seen.run;
  const id = record.runId;
  if (!seen.read) return record; // an unconfirmed start that is still not found
  const read = seen.read;
  const talk = opts.record.said !== undefined;
  const again = talk ? ' The map is unchanged.' : ' The comments are not marked sent; send them again when the map is ready.';
  // Someone who may not see the run ends nobody's talk: the page asks again and again, for everyone who has it open.
  if (talk && !read.ok && read.status === 403) return record;
  // For the same reason one "no such run" does not end it either: `watchRun` says when the run is lost.
  if (!talk && !read.ok && (read.status === 404 || read.status === 403)) {
    const why = read.status === 404
      ? `The factory does not know Archie's run ${id}, so the revision could not be read.`
      : `The factory refused to show Archie's run ${id}, so the revision could not be read.`;
    return opts.store.put({
      ...record,
      state: 'failed',
      progress: why,
      failure: why + again,
    });
  }
  if (!seen.finished || !read.ok) {
    if (record === opts.record) return record;
    return opts.view && !viewStores(opts.record, record) ? opts.store.note(record) : opts.store.put(record);
  }
  let next: ArchieRevisionRecord = record;
  let wrong = '';
  if (read.state === 'DONE') {
    const notApplied = (why: string): ArchieRevisionRecord => ({
      ...record,
      state: 'failed',
      progress: `Archie finished in the factory (run ${id}), but the revised map was not stored: ${why}.`,
      failure: `Archie finished in the factory (run ${id}), but the revised map was not stored: ${why}.` + again,
    });
    try {
      const stored = opts.revisions.stored(record.productId, record.mapId);
      const said = talk ? talkAnswer(read.result) : null;
      if (talk && !said) throw new IntentMapResultError(ranOutOfSteps(read.result) ? OUT_OF_STEPS : 'it holds no answer the portal can read');
      // A question is answered in words; only a changed map is a new revision.
      if (said && !said.map) return opts.store.put({ ...record, state: 'succeeded', answer: said.answer, progress: `Archie answered (run ${id}).` });
      const map = intentMapFromResult(said ? said.map : read.result);
      const revised = revisedEpicFor(map, record.mapId, stored.find((r) => r.revision === record.fromRevision)?.data ?? stored.at(-1)?.data);
      const currentRevision = stored.at(-1)?.revision ?? record.fromRevision;
      if (!revised) {
        wrong = `the answer holds no map of ${record.mapId}, the epic that was asked about`;
        next = {
          ...record,
          state: 'failed',
          progress: `Archie's run ${id} finished without a revised map for ${record.mapId}.`,
          failure: `Archie's run ${id} finished without a revised map for ${record.mapId}.` + again,
        };
      } else if (said && hashEpicMap(revised.json) === hashEpicMap(stored.find((r) => r.revision === record.fromRevision)?.data ?? {})) {
        next = { ...record, state: 'succeeded', answer: said.answer, progress: `Archie answered (run ${id}).` };
      } else if (opts.locks.isLocked(record.productId, record.mapId)) {
        next = notApplied('the map is locked by approval, so the approved revision is unchanged');
      } else if (currentRevision !== record.fromRevision) {
        next = notApplied(`a newer revision (${currentRevision}) was stored while Archie was working, so it is unchanged`);
      } else {
        const published = opts.revisions.record({
          productId: record.productId,
          mapId: record.mapId,
          data: revised.json,
          summary: [said ? `${said.answer} (${record.sentBy} asked Archie on this page, run ${id}.)` : `Archie revised this epic map from the team's comments in the factory (run ${id}).`],
          publishedBy: 'archie',
        });
        if (!said) opts.comments.markSentIds(record.productId, record.commentIds);
        opts.comments.carryUnsent(record.productId, record.mapId, record.fromRevision, published.revision);
        next = {
          ...record,
          ...(said ? { answer: said.answer } : {}),
          state: 'succeeded',
          publishedRevision: published.revision,
          progress: `Archie finished in the factory (run ${id}) and published revision ${published.revision} of ${record.mapId} from ${said ? 'what was asked on its page' : 'the team\'s comments'}.`,
        };
      }
    } catch (err) {
      const reason = err instanceof IntentMapResultError ? err.reason : 'the result could not be read';
      if (err instanceof IntentMapResultError) wrong = reason;
      next = {
        ...record,
        state: 'failed',
        progress: `${talk ? `Archie's answer (run ${id}) could not be used` : `Archie's run ${id} finished without a valid intent map`}: ${reason}.`,
        failure: `${talk ? `Archie's answer (run ${id}) could not be used` : `Archie's run ${id} finished without a valid intent map`}: ${reason}.` + (record.skillsUnread && err instanceof IntentMapResultError ? maybeOldSkills('archie', 'Archie', talk ? 'chat' : '') : '') + again,
      };
    }
  } else if (ARCHIE_END_FAILED.has(read.state)) {
    const err = read.error ? ' ' + read.error.replace(/[.]?$/, '.') : '';
    next = {
      ...record,
      state: 'failed',
      progress: `Archie's run ${id} in the factory ended ${read.state}.` + err,
      failure: `Archie's run ${id} in the factory ended ${read.state}.` + err + again,
    };
    wrong = endedBadly(read.state, err);
  }
  if (wrong) next = orAgain(next, wrong, opts.again);
  return isDeepStrictEqual(next, record) ? record : opts.store.put(next);
}

/** Submit a PRD to Archie in the factory. The portal does not draft the map on this path. */
async function submitPrdToFactoryArchie(opts: {
  intake: ArchieIntakeStore;
  runs: ArchieRunStore;
  runner: FactoryArchieRunner;
  product: Product;
  actor: string;
  sessionId: string;
  prd: string;
  file?: PrdFileNote;
  /** From the chat about an idea: the session of an earlier try, when there was one. */
  chat?: { before?: string };
}): Promise<{ session: ArchieSession; run: ArchieRunRecord }> {
  const before = opts.chat?.before ? opts.runs.get(opts.chat.before) : null;
  // The team goes on without a run that is held up.
  if (before && isHeldUp(before)) opts.runs.put({ ...before, state: 'failed', progress: `Archie's run ${before.runId} was held up, and he was asked again.` });
  // While it is not known whether he started, trying again is the same start, so it keeps its session and its record.
  const same = before?.state === 'unknown' ? opts.intake.get(before.sessionId) : null;
  const opened = same ?? opts.intake.open({
    productId: opts.product.productId,
    productName: opts.product.name,
    actor: opts.actor,
    prd: opts.prd,
    file: opts.file,
    runner: 'factory',
    archieReply: 'The Product Portal is handing your PRD to Archie in the factory.',
  });
  const started = await opts.runner.start({
    product: opts.product,
    prd: opened.prd,
    authorization: { principal: opts.actor, sessionId: opts.sessionId },
    ...(opts.chat ? { again: 'press "Try again"' } : {}),
  });
  const now = new Date().toISOString();
  const run = opts.runs.put({
    sessionId: opened.id,
    productId: opts.product.productId,
    submittedBy: opts.actor,
    runner: 'factory',
    archieAgentId: started.agentId ?? opts.runner.archieAgentId,
    runId: started.runId,
    state: started.state,
    progress: started.progress,
    ...(started.failure ? { failure: started.failure } : {}),
    ...(started.intentMap ? { intentMap: started.intentMap } : {}),
    ...(started.watch ? { watch: started.watch } : {}),
    ...(started.skillsUnread ? { skillsUnread: true as const } : {}),
    submittedAt: same ? before!.submittedAt : now,
    updatedAt: now,
  });
  const session = opts.intake.setArchieReply(opened.id, archieReplyText(run, opts.product.productId)) ?? opened;
  return { session, run };
}

async function renderDraftMap(productId: string, draft: DraftRevision, which: string): Promise<string | null> {
  if (which === 'initiative') {
    if (!draft.initiative) return null;
    return mapPage(draft.initiative, mapLinks(productId, draft, 'initiative'));
  }
  const match = /^epic-(\d+)$/.exec(which);
  if (!match) return null;
  const found = draft.maps.find((map) => map.epicNumber === Number(match[1]));
  if (!found) return null;
  return mapPage(found.json, mapLinks(productId, draft, 'epic'));
}

const PRD_BEING_SENT = 'A PRD of this product is being sent to Archie now, so this one was not sent. Look again in a moment.';

/** Where a PRD is sent to, as a page's form or as a call. */
const bringsPrd = (method: string | undefined, parts: readonly string[]): boolean =>
  method === 'POST' && ((parts.length === 4 && (parts[0] === 'ui' || parts[0] === 'portal-api') && parts[1] === 'products' && parts[3] === 'prd')
    || (parts.length === 2 && parts[0] === 'portal-api' && parts[1] === 'products'));

interface SentPrd { prd: string; file?: { name: string; bytes: Buffer } }

/** A PRD as it was sent: the pasted text, or a file that is not read yet. Called once it is known that the person is on the team. */
async function sentPrd(req: IncomingMessage): Promise<SentPrd> {
  const ctype = String(req.headers['content-type'] ?? '');
  const json = ctype.includes('application/json');
  if (ctype.includes('multipart/form-data')) {
    fileRequests.add(req);
    const bytes = await rawBytes(req);
    let form;
    try { form = await new Response(new Uint8Array(bytes), { headers: { 'content-type': ctype } }).formData(); } catch { throw new PrdFileError('prd_file_invalid', 'The form did not arrive whole, so nothing was sent. Send it again.'); }
    const [prd, file] = [form.get('prd'), form.get('file')];
    // A form without a chosen file still has an empty one.
    return { prd: typeof prd === 'string' ? prd : '', ...(file instanceof File && (file.name || file.size) ? { file: { name: file.name, bytes: Buffer.from(await file.arrayBuffer()) } } : {}) };
  }
  if (!json) return { prd: String(new URLSearchParams(await rawBody(req)).get('prd') ?? '') };
  fileRequests.add(req);
  const raw = await rawBody(req);
  const parsed = raw ? parseJsonBody(raw) as { prd?: unknown; file?: unknown } : {};
  if (parsed.file !== undefined && parsed.file !== null) return { prd: String(parsed.prd ?? ''), file: fileInJson(parsed.file) };
  // Only a file may be larger than any other body.
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new RequestBodyTooLargeError();
  return { prd: String(parsed.prd ?? '') };
}

/** The text that Archie gets, and where it was read from. */
async function prdOf(sent: SentPrd, sender: PrdFileSender): Promise<{ prd: string; file?: PrdFileNote }> {
  if (!sent.file) return { prd: sent.prd };
  if (sent.prd.trim()) throw new PrdFileError('prd_file_and_text', 'There is a file and pasted text, and a PRD is one of them. Send only the file, or only the text.');
  const { text, note } = await prdFiles.read(sent.file, sender);
  return { prd: text, file: note };
}

const retryHeader = (err: unknown): Record<string, string> => (err instanceof PrdFileError && err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {});

function isForm(req: IncomingMessage): boolean {
  return String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}

function wordmark(company: string): string {
  const name = company.trim();
  if (!name) return '<a class="wordmark" id="wordmark" href="/ui/setup">Product portal</a>';
  return `<a class="wordmark" id="wordmark" href="/ui/setup"><span class="co">${escapeHtml(name)}</span><span class="sep" aria-hidden="true">|</span><span class="portal">Product portal</span></a>`;
}

// Fleet setup (for the fleet admin) and product onboarding (for a product team) are two screens from one page
// (docs/guided-setup.md, "Fleet setup and product onboarding are separate screens"). Each keeps only its own checklist.
export const PRODUCT_SETUP_PATH = '/ui/setup/product';
const SETUP_SCREENS = {
  fleet: {
    title: 'Fleet setup',
    heading: 'Set up the fleet',
    sub: 'For the fleet admin. Flo will ask a few quick questions. Pick an answer each time. No forms.',
    keep: 'FLEET',
  },
  product: {
    title: 'Your product',
    heading: 'A question about your product',
    sub: 'Flo asks what is still open about a product\'s repo, or where Thanos creates its cloud.',
    keep: 'PRODUCT',
  },
  // The chat about an idea is on the same page and in the same client (docs/archie-intent-map.md, section 12).
  idea: {
    title: 'Chat with Flo',
    heading: 'Tell Flo your idea',
    sub: 'Flo asks a few questions and writes down what she understood. When you say it is right, Archie draws the map.',
    keep: 'IDEA',
  },
} as const;
function renderSetup(company: string, principal: string, mode: keyof typeof SETUP_SCREENS, admin: boolean, product?: Product): string {
  const screen = SETUP_SCREENS[mode];
  const switchLink = product ? `<a class="switch" href="/ui/products/${encodeURIComponent(product.productId)}">Back to ${escapeHtml(product.name)}</a>`
    : mode === 'product' && admin ? '<a class="switch" href="/ui/setup">Back to fleet setup</a>' : '';
  return Object.values(SETUP_SCREENS).filter((s) => s !== screen)
    .reduce((page, other) => page.replace(new RegExp(`<!--${other.keep}-->[\\s\\S]*?<!--/${other.keep}-->\\n?`), ''), SETUP)
    .replace(`<!--${screen.keep}-->\n`, '').replace(`<!--/${screen.keep}-->\n`, '')
    .replace('<!--TITLE-->', screen.title).replace('<!--MODE-->', mode).replace('<!--PRODUCT-ID-->', escapeHtml(product?.productId ?? ''))
    .replace('<!--HEADING-->', screen.heading).replace('<!--SUB-->', screen.sub)
    .replace('<!--SWITCH-->', switchLink)
    .replace('<!--WORDMARK-->', wordmark(company)).replace('<!--WHO-->', escapeHtml(principal));
}


export function defaultsFromAdmin(settings: FleetAdminSettings): NewProductDefaults {
  const p = settings.new_product;
  const visibility: RepoVisibility | '' = p.repo_visibility === 'public' || p.repo_visibility === 'internal' || p.repo_visibility === 'private'
    ? p.repo_visibility
    : '';
  return {
    github_org: p.github_org,
    repo_name_rule: p.repo_name_rule,
    repo_visibility: visibility,
    repo_template: p.repo_template,
    base_branch: p.base_branch,
    required_checks: p.required_checks,
    backlog_tool: p.backlog_tool,
  };
}

export function createPortal(deps: PortalDeps) {
  const resolver = new ConfigResolver(deps.configs, deps.lastResolved ?? new InMemoryLastResolvedLog());
  const rounds = deps.reviewRounds ?? new InMemoryReviewRoundStore();

  const smallWork = deps.smallWork ?? new InMemorySmallWorkStore();
  const productLookup = deps.productLookup ?? deps.registry;
  const fallbackProductId = deps.fallbackProductId ?? DEFAULT_FALLBACK_PRODUCT_ID;
  // Two drafts switch the optional cost module on differently: #59 loads it through the fleet module list
  // (deps.fleet), #52 lists it in deps.modules. Either switch turns it on.
  let fleetReady: Promise<StartedFleet> | undefined;
  const fleetFor = (): Promise<StartedFleet> => {
    fleetReady ??= (async () => {
      const base = deps.fleet ?? MODULE_OFF;
      if (base.costEnabled || !(deps.modules ?? []).includes('cost')) return base;
      return startFleet({ modules: [...base.moduleNames, 'cost'] });
    })();
    return fleetReady;
  };
  const sessions = deps.sessions ?? new MemorySessionStore();
  const factorySignIn = deps.factorySignIn ?? null;
  const devTypedLogin = deps.devTypedLogin ?? Boolean(process.env.NODE_TEST_CONTEXT);
  const signInPage = (returnTo: string, error?: string) =>
    loginPage(returnTo, { factory: Boolean(factorySignIn), typed: devTypedLogin, error });
  const grooming = deps.grooming ?? new GroomingWorkspace({ approvals: deps.approvals });
  const approvals = deps.approvals ?? grooming.approvals;
  const agentAssertions = deps.agentAssertions ?? null;
  const agentCredentials = agentAssertions ? new AgentCredentials() : deps.agentCredentials ?? new AgentCredentials();
  const epicReviews = deps.epicReviews ?? new EpicReviewStore();
  const intake = deps.intake ?? new ArchieIntakeStore();
  const drafts = deps.drafts ?? new DraftStore();
  const archieRuns = deps.archieRuns ?? new ArchieRunStore();
  const archieRevisions = deps.archieRevisions ?? new ArchieRevisionStore();
  const ideaChats = deps.ideaChats ?? new IdeaChatStore();
  const settings = deps.settings ?? new MemoryFleetSettingsStore();
  const adminStore = deps.adminSettings ?? new InMemoryAdminSettingsStore();
  const stateDir = deps.fleetStateDir ?? fleetStateDir();
  const thanosSwitches = new ThanosSwitches(stateDir, adminStore, deps.configs, deps.thanosExec);
  const agentRecords = new AgentRecords(stateDir, thanosSwitches, async (id) => (await deps.registry.list()).find((p) => p.productId === id)?.repos[0], async () => { const p = await deps.registry.get(FLEET_TEST_PRODUCT_ID); return p?.fleetTest ? p.productId : undefined; });
  // An install from before the setting, and settings changed while the portal was stopped.
  void thanosSwitches.write().catch((err: Error) => console.error(`Thanos's setting: ${err.message}`));
  const knownPeople = deps.knownPeople ?? new InMemoryKnownPeopleStore();
  const knownFleet = deps.knownFleet ?? new KnownFleetStore();
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const startCheckModules = deps.startCheckModules ?? [];
  const productStartState = deps.productStartState ?? new InMemoryProductStartState();
  // #89: cost code is reached only through the loaded cost module, so with the module off none of it runs.
  let costState: Promise<{ fleet: StartedFleet; ns: Record<string, unknown> | null; charges: ChargeLedgerLike | null; billing: BillingStoreLike | null; estimates: EstimateStoreLike | null }> | undefined;
  const costStateFor = () => {
    costState ??= (async () => {
      const fleet = await fleetFor();
      const ns = costNs(fleet);
      return {
        fleet,
        ns,
        charges: ns ? ((deps.charges as ChargeLedgerLike | undefined) ?? runCosts) : null,
        billing: ns ? ((deps.billing as BillingStoreLike | undefined) ?? new (costCtor<BillingStoreLike>(ns, 'InMemoryBillingStore'))()) : null,
        estimates: ns ? ((deps.estimates as EstimateStoreLike | undefined) ?? new (costCtor<EstimateStoreLike>(ns, 'InMemoryEstimateStore'))()) : null,
      };
    })();
    return costState;
  };
  const moduleOffWork = new ModuleOffWork();
  const stories = deps.stories ?? new StoryBoard();
  const runCosts = deps.runCosts ?? new RunCostStore();

  /** Charges a recorded run to its product's cost center, and asks for the approval of that cost. */
  async function chargeRun(run: { runId?: string; productId?: string; costUsd?: number }) {
    const st = await costStateFor();
    const result = await (costFn(st.ns!, 'finishRun') as (input: unknown, d: unknown) => Promise<{ charge: { productId: string } | null }>)(run, {
      registry: deps.registry,
      ledger: st.charges,
      modules: st.fleet.moduleNames,
    });
    if (result.charge) await (costFn(st.ns!, 'noteChargeForApproval') as (charge: unknown, d: unknown) => Promise<unknown>)(result.charge, await billingDeps(result.charge.productId));
    return result;
  }

  async function billingDeps(productId?: string) {
    const st = await costStateFor();
    const latest = productId && st.estimates ? await st.estimates.latest(productId) : null;
    return {
      registry: deps.registry,
      store: st.billing,
      modules: st.fleet.moduleNames,
      estimate: latest ? { estimateId: latest.estimateId, totalExpectedUsd: latest.totalExpectedUsd } : null,
    };
  }
  const creator = deps.repoCreator ?? unconfiguredRepoCreator;
  const commits = deps.firstCommit ?? unconfiguredFirstCommitWriter;
  const visibility = deps.visibility ?? unconfiguredRepoVisibility;
  const factoryUrl = (deps.factoryUrl ?? factorySignIn?.factoryOrigin ?? process.env.PORTAL_FACTORY_URL ?? '').trim();
  // The portal's own server calls to the factory go to its internal address when one is known (FACTORY_URL on a
  // factory-hosted portal); the browser still signs in through the public factory, and agent names still come
  // from the public factory host (docs/portal-sign-in.md, "The Portal as a factory add-on service").
  const factoryInternalUrl = (factorySignIn && factorySignIn.apiOrigin !== factorySignIn.factoryOrigin
    ? factorySignIn.apiOrigin : process.env.PORTAL_FACTORY_INTERNAL_URL?.trim()) || '';
  const factoryFetch = factoryUrl && factoryInternalUrl
    ? internalFactoryFetch(deps.fetch ?? globalThis.fetch, factoryUrl, factoryInternalUrl) : deps.fetch;
  const factoryFetchOpt = factoryFetch ? { fetch: factoryFetch } : {};
  // Team members through the products API: only on a portal pointed at a factory.
  const teamIdentityErrors = async (input: { pm?: unknown; techLead?: unknown; team?: unknown }, principal?: string): Promise<string[]> => {
    if (!factoryUrl) return [];
    const unknown = unknownTeamIds(input, knownFactoryIdentities(await knownPeople.list(), principal), true);
    return unknown.length ? [unknownTeamIdsMessage(unknown, principal)] : [];
  };
  /** Why this team cannot be saved: on a factory, someone on it is not known there. Empty when it can. */
  const unknownMembers = async (team: unknown, principal: string): Promise<string> => {
    if (!factoryUrl || !Array.isArray(team) || validateTeam(team as TeamMember[]).length) return '';
    const unknown = unknownTeamIds({ team }, knownFactoryIdentities(await knownPeople.list(), principal), false);
    return unknown.length ? unknownTeamIdsMessage(unknown, principal) : '';
  };
  /** Anyone on a product's team adds one person, and takes off whom `whyNotRemoved` lets them. Roles are given by the product owner (PUT /api/products/:id/team). */
  const changeMember = async (by: PortalSession, product: Product, ask: { add?: unknown; remove?: unknown }): Promise<{ status: number; message: string } | null> => {
    const [add, remove] = [ask.add, ask.remove].map((v) => (typeof v === 'string' ? v.trim() : ''));
    if (Boolean(add) === Boolean(remove)) return { status: 400, message: 'Write how the person signs in, like user:pat.' };
    if (add) {
      const wrong = validateTeam([{ id: add, role: 'member' }]).length ? 'Write how the person signs in, like user:pat.' : await unknownMembers([{ id: add, role: 'member' }], by.principal);
      if (wrong) return { status: 400, message: wrong };
    }
    const wrong = await productLock.run(product.productId, async () => {
      // Read again inside the lock: the person may have been taken off a moment ago.
      const now = await deps.registry.get(product.productId) ?? product;
      if (!isProductMember(now, by.principal)) return { status: 403, message: 'Only people on the team change it.' };
      if (add) {
        if (!now.team.some((m) => m.id === add)) await deps.registry.setTeam(product.productId, [...now.team, { id: add, role: 'member' }]);
        return null;
      }
      const no = whyNotRemoved(now, by.principal, remove!);
      if (no) return no;
      if (now.team.some((m) => m.id === remove)) await deps.registry.setTeam(product.productId, now.team.filter((m) => m.id !== remove));
      return null;
    });
    if (!wrong) await productTeams?.sync({ sessionId: by.id }, product.productId);
    return wrong;
  };
  // Fleet admin check (docs/guided-setup.md, "Fleet admin check"). A check passed in is kept. Otherwise, on a portal
  // pointed at a factory, a fleet admin is a factory admin (or named in PORTAL_FLEET_ADMINS). With no factory, not an admin.
  const identityCheck = factoryUrl ? new FactoryAdminCheck({ factoryUrl, sessions, fetch: factoryFetch }) : null;
  const factoryAdminCheck = deps.isAdmin ? null : identityCheck;
  /**
   * Asks the factory again who a person is before a decision is taken in their name. With no factory there is nobody to
   * ask, and a development sign-in has no factory authorization to ask with.
   */
  const confirmPerson = async (s: PortalSession): Promise<'same' | 'ended' | 'unknown'> =>
    !identityCheck || (devTypedLogin && !s.factoryGrant) ? 'same' : identityCheck.confirm(s);
  /** Ends a person's factory authorization with their session. Never waited for longer than two seconds. */
  const revokeGrant = async (s: PortalSession): Promise<void> => {
    identityCheck?.forget(s.id);
    if (!s.factoryGrant || !factorySignIn) return;
    await Promise.race([factorySignIn.revoke(s.factoryGrant), new Promise((resolve) => { setTimeout(resolve, 2_000).unref(); })]);
  };
  // A person's own AI acts under their session: it ends with it, and keeps it while the person is not in the browser.
  const aiAccess = deps.aiAccess ?? new AiAccessDesk();
  const aiRecords = deps.aiRecords ?? new AiRecords();
  const proxies = trustedProxyCount();
  aiAccess.onHold = (id, until) => sessions.hold?.(id, until);
  const endSession = (s: PortalSession): Promise<void> => {
    aiAccess.endSession(s.id);
    sessions.delete(s.id);
    return revokeGrant(s);
  };
  if (sessions instanceof MemorySessionStore) sessions.onEnd = (s) => { aiAccess.endSession(s.id); void revokeGrant(s); };
  // GitHub App checks (docs/guided-setup.md, "The repo check reads each fleet agent's GitHub App from the factory").
  // On a portal pointed at a factory whose inspector is the unconfigured one, read each fleet agent's GitHub App from
  // the factory with the signed-in person's own factory authorization. An inspector passed in is kept.
  const factoryGitHubApps = factoryUrl && deps.inspector === unconfiguredInspector
    ? new FactoryGitHubApps({ factoryUrl, sessions, ...factoryFetchOpt })
    : null;
  const inspectorFor = (req: IncomingMessage, deadline: Deadline): InstallationInspector =>
    factoryGitHubApps ? factoryGitHubApps.inspectorFor(sessionFromRequest(sessions, req), deadline) : deps.inspector;
  const adminStanding = async (req: IncomingMessage): Promise<AdminStanding> => {
    const s = sessionFromRequest(sessions, req);
    if (s && !deps.isAdmin && factoryAdminCheck) return factoryAdminCheck.standing(s);
    return s && deps.isAdmin?.(req) ? 'admin' : 'no';
  };
  const isAdmin = async (req: IncomingMessage): Promise<boolean> => await adminStanding(req) === 'admin';
  const startAttempts = deps.startAttempts ?? new StartAttempts();
  const repoOwnership = deps.repoOwnership ?? new RepoOwnership();
  const serviceToken = deps.runChecks?.serviceToken;
  // Each product's own team on the factory (docs/factory-teams.md).
  const teamsClient = factoryUrl ? new FactoryClient({ factoryUrl, sessions, ...factoryFetchOpt }) : null;
  const productTeams = teamsClient ? new ProductTeams({
    registry: deps.registry, addon: deps.addonName ?? process.env.ADDON_NAME?.trim(),
    send: async (sessionId, method, path, body) => { const grant = teamsClient.grant(sessionId); return grant ? teamsClient.send(sessionId, grant, method, path, body) : null; },
    agents: (by) => appSetupFactory!.fleetAgents(by), underWay: () => withoutTeam(), dataDir: deps.lostWorkDir,
    ...(factoryUrl && deps.runChecks && deps.runChecks.intervalMs > 0 ? { signedIn: (by: string) => sessions.signedIn?.(by) } : {}),
  }) : null;
  // With a factory configured, Flo is started in the factory. The local stand-in is only for development and tests.
  const flowRunner: FlowRunner = deps.flowRunner ?? (factoryUrl
    ? new GuidedFlowRunner({
      factoryUrl,
      flowAgentId: flowAgentIdFromEnv(process.env, factoryUrl),
      findInstalled: !agentIdIsExplicit(process.env, 'flow'),
      known: knownFleet,
      registry: deps.registry,
      sessions,
      startAttempts,
      ownership: repoOwnership,
      ...(productTeams ? { teams: productTeams } : {}),
      ...(serviceToken ? { serviceToken } : {}),
      mapData: (productId, mapId, revision) => {
        const found = resolveProductMap({ productId, mapId, drafts });
        if (!found) return undefined;
        try { return revisions.get(productId, mapId, revision, found.data).data; } catch { return undefined; }
      },
      ...factoryFetchOpt,
    })
    : new LocalFlowRunner({
        registry: deps.registry,
    repoCreator: creator,
    firstCommit: commits,
        visibility,
      }));

  /** Goes in progress, per locked map, so concurrent goes start Flo once (docs/flow-handoff.md). */
  const goInFlight = new Map<string, Promise<void>>();
  /** A POST that is making or restarting the fleet's test product, so concurrent POSTs get one answer. */
  let testProductInFlight: Promise<{ status: number; body: Record<string, unknown> }> | null = null;
  /** Which of Flo's runs is looking at an approved map now. */
  const flowTurns = new FlowTurns({ dataDir: deps.lostWorkDir });
  /** What Flo missed on each map, as the last run check found it. */
  const missed = new Map<string, Missed>();
  /** Sends to Archie in progress, per map, so concurrent sends start Archie once (section 6). */
  const archieSendInFlight = new Map<string, Promise<void>>();
  const comments = deps.comments ?? new MapCommentStore();
  const revisions = deps.revisions ?? new MapRevisionStore();
  const locks = deps.locks ?? new MapLockStore();
  const demoRecords = deps.mapProgress ?? new MapProgressStore();
  /** Where the product runs, from its recorded deployment: an http or https address, or nothing. */
  const runningAddress = async (productId: string): Promise<string | undefined> => {
    try {
      // The fleet's test product, whose environment others share: only a product marked fleetTest counts.
      const fleet = (await deps.registry.get(FLEET_TEST_PRODUCT_ID))?.fleetTest ? FLEET_TEST_PRODUCT_ID : undefined;
      const recorded = (await productEnvironmentView(stateDir, productId, fleet)).deployment;
      // No record of the infrastructure says nothing; one that says that nothing was made does.
      const infra = recorded?.url ? await readInfra(stateDir, productId, recorded.environment) : undefined;
      const said = infra && !infraMayExist(infra) ? null : recorded?.url;
      const at = said ? new URL(said) : null;
      return at && /^https?:$/.test(at.protocol) && !at.username && !at.password ? at.href : undefined;
    } catch (e) {
      console.log(`Demos: where ${productId} runs could not be read (${e instanceof Error ? e.message : String(e)})`);
      return undefined;
    }
  };
  /** The product's approved epic maps, each as it was approved, in the order they were approved. */
  const approvedMaps = (productId: string) => {
    const locked = locks.list(productId);
    const data = revisions.dataOf(productId, locked);
    return locked.flatMap((l, i) => (data[i] === undefined ? [] : [{ mapId: l.mapId, revision: l.revision, data: data[i], ...(l.contentHash === undefined ? {} : { contentHash: l.contentHash }), ...(l.epicIssue === undefined ? {} : { epicIssue: l.epicIssue }) }]));
  };
  /** What the demos of each approved map that counts now have come to. */
  const progressNow = (productId: string) => {
    const maps = approvedMaps(productId);
    const records = currentRecords(demoRecords.get(productId), maps);
    return currentMaps(maps).map((m) => mapProgress(m, stories.list(productId), records));
  };
  /** A story of the map is with Cody or done. One that only has a demo, waits, or gave its place back is not: the wake for it can be lost or refused. */
  const workBegun = (productId: string, mapId: string): boolean => {
    const begun = new Set(stories.list(productId).filter((s) => s.state !== 'released').map((s) => s.story));
    return demoRecords.get(productId).links.some((l) => l.map === mapId && begun.has(l.story));
  };
  const isGoing = (p: Product) => Boolean(p.flowRun && (isUnfinished(p.flowRun.state) || (p.flowRun.state === 'unknown' && !neverConfirmed(p.flowRun))));
  /** Agents have built on it. */
  const built = (p: Product): boolean => locks.list(p.productId).some((l) => workBegun(p.productId, l.mapId)) || progressNow(p.productId).some((m) => m.done > 0);
  /** Flo was told to go on it, or agents have built on it: what became of a later start of her does not hold it up. */
  const atWork = (p: Product): boolean => locks.list(p.productId).some((l) => l.flow.runId) || built(p);
  /** How Flo's setup of a product goes (setup/flow-run.ts), with what the portal knows about the work on it. */
  const setupOf = (p: Product, begun = built(p)) => onboardingOf(p, begun, sdlcWanted(p));
  /** An existing product without a known sdlc.yaml, which the agents have not started on. One she was told to go on is left alone. */
  const sdlcWanted = (p: Product): boolean => isFactoryFlowRunner(flowRunner) && p.kind !== 'new' && !p.sdlcCommit && !atWork(p);
  /** The main repo of such a product, where she looks for sdlc.yaml or adds it. */
  const sdlcFor = (p: Product): string | undefined => (sdlcWanted(p) ? mainRepoWaited(p) ?? p.repos[0] : undefined);
  /** A start of Flo on it creates no repo and protects none, so the company's answer to who may does not matter. */
  const makesNoRepo = (p: Product): boolean => p.kind !== 'new' && p.repos.length > 0 && !p.branchProtectionYes;
  /** The repo a map says it is for, when it is none of the product's. '' when the map names none, or nobody knows the product's yet. */
  const strangeRepo = (p: Product, data: unknown): string => {
    const epic = (data as { epic?: { repo?: unknown } } | null)?.epic;
    const named = typeof epic?.repo === 'string' ? epic.repo.trim() : '';
    const planned = p.flowRun?.onboarding?.planned?.repo;
    const own = [...p.repos, ...(p.reposToProve ?? []), ...(planned ? [planned] : [])].map((r) => r.toLowerCase());
    return named && own.length && !own.includes(named.toLowerCase()) ? named : '';
  };
  /** Her last run ended well, and yet the product is not set up: the chat offers to start her again, and says why. */
  const startAgain = (p: Product): { startAgain?: string; lookNow?: string } => {
    const setup = setupOf(p);
    if (setup?.pull) return { startAgain: `${setup.why} ${nextLookText(setup.pull, sdlcLook(p))}`, lookNow: setup.pull.url };
    return setup?.unsure && setup.state === 'failed' ? { startAgain: `${setup.why}${setup.sdlc ? ` ${sdlcConsent(setup.sdlc)}` : ''}` } : {};
  };
  /** Why Flo is not told to go yet: her run on the map would hide that she did not finish setting the product up. */
  const notSetUp = (p: Product): string => {
    // A product with its own repos waits only for its sdlc.yaml: the rest of what she looks at there she looks at again on the map.
    if (p.kind !== 'new' && !sdlcWanted(p)) return '';
    const setup = setupOf(p);
    if (!setup && p.kind !== 'new' && p.repos.length && !p.flowRun) return `Flo was not started on ${p.name} yet, so no sdlc.yaml is known for it. Start her first, on the product's page.`;
    if (!setup) return '';
    if (setup.state !== 'working' && atWork(p)) return '';
    if (setup.state === 'working') return `${setup.why} Tell her to go when she is done.`;
    if (setup.pull) return `${p.name} has no sdlc.yaml yet. ${setup.why} Tell her to go once it is merged.`;
    return `Flo did not finish setting ${p.name} up: ${setup.why} ${setup.state === 'held' ? 'That has to be put right first.' : 'Start her again first, on the product\'s page.'}`;
  };
  /** The products with an approved map that agents work on since before the product had its team. */
  const withoutTeam = async (): Promise<string[]> => (await deps.registry.listIds()).filter((id) => progressNow(id).some((m) => {
    const flow = locks.get(id, m.map)?.flow;
    return m.done < m.total && flow && !flow.teamId && (flow.state === 'unknown' || (flow.runId && flow.state !== 'failed' && flow.state !== 'lost' && (flow.state !== 'succeeded' || workBegun(id, m.map))));
  }));
  /** What a story can say it waits for when that is an agent: its name, its role or its id. */
  const agentNames = new Set([
    ...['flow', 'archie', 'cody', 'rev', 'tessa', 'thanos'].flatMap((role) => [role, isFactoryFlowRunner(flowRunner) ? flowRunner.flowAgentId.replace(/flow$/, role) : role]),
    'flo', ...installedFleetAgents().keys(),
  ].map((name) => name.toLowerCase()));
  const clockNow = () => (deps.runChecks?.clock ?? systemClock).now();
  /** What is known about the map's work, when Flo was told to go. A text: why nobody may be started for it, and who changes that. Null: she was not told to. */
  const mapFacts = async (productId: string, mapId: string): Promise<MapFacts | string | null> => {
    const lock = locks.get(productId, mapId);
    const product = lock && (lock.flow.runId || lock.flow.state === 'unknown' || lock.flow.later) ? await deps.registry.get(productId) : null;
    if (!lock || !product) return null;
    const waited = mainRepoWaited(product);
    if (waited) return `The work stands still, because the repo ${waited} is not connected to ${product.name} yet. An admin of that repo connects it on the product's page, and the work then goes on by itself.`;
    const maps = approvedMaps(productId);
    const map = currentMaps(maps).find((m) => m.mapId === mapId);
    if (!map) {
      return maps.some((m) => m.mapId === mapId) ? 'A later approved map of the same epic took the place of this one, so nothing more is built from this one. The work goes on with the later map, on its own page.'
        : 'The work stands still, because the portal cannot find the approved map in its data folder. A fleet admin puts the folder back from its backup, or the team has Archie draw the map again and approves it.';
    }
    if (map.contentHash && hashContent(map.data) !== map.contentHash) {
      return 'The work stands still, because the map that the portal holds is not the one that was approved. A fleet admin puts the approved one back from the backup of the data folder, or the team has Archie draw the map again and approves it. Nothing is built from a map that nobody approved.';
    }
    const all = stories.list(productId);
    const records = currentRecords(demoRecords.get(productId), maps);
    const planned = planMap(map, all, records);
    const mine = new Set(records.links.filter((l) => l.map === mapId).map((l) => l.story));
    const own = all.filter((s) => mine.has(s.story));
    const review = lock.epicIssue === undefined ? null : epicReviews.get(productId, lock.epicIssue);
    return {
      productId, mapId, flow: lock.flow,
      // The same run is newer on the map: a go or a page view stores there that it has ended.
      ...(product.flowRun && product.flowRun.runId !== lock.flow.runId ? { productRun: product.flowRun } : {}),
      demos: [...planned.demos.values()], needs: planned.needs, stories: own,
      progress: [
        lock.lockedAt, ...own.map(movedAt), ...(review ? [review.recordedAt] : []),
        ...[...records.changes, ...records.checks, ...records.signOffs].filter((x) => x.map === mapId).map((x) => x.at),
      ],
      heard: [...own.flatMap((s) => [s.startedAt, s.updatedAt, ...(s.checkedAt ? [s.checkedAt] : [])]), ...[...records.waits, ...records.holds].filter((x) => mine.has(x.story)).map((x) => x.since)],
      waits: flowTurns.awaited(`${productId}::${mapId}`, clockNow()), looking: flowTurns.looking(`${productId}::${mapId}`, clockNow()),
      cancelled: flowTurns.awaited(`${productId}::${mapId}`, clockNow()).flatMap((w) => (w.cancelled && !w.passed ? [{ who: w.agent, ...w.cancelled }] : [])).sort((a, b) => a.at.localeCompare(b.at)).at(-1),
      acted: [...records.signOffs, ...records.changes].filter((x) => x.map === mapId).map((x) => x.at).sort().at(-1),
      ended: flowTurns.endedAt(`${productId}::${mapId}`, clockNow()), missed: missed.get(`${productId}::${mapId}`),
      agents: agentNames,
      checkAfterMinutes: resolveConfig((await deps.configs.latest(productId))?.overrides ?? {}).stories.check_after_minutes,
    };
  };
  const flowHook = factoryUrl && deps.runChecks && deps.runChecks.intervalMs > 0 && isFactoryFlowRunner(flowRunner)
    ? new FlowHook({ factoryUrl, dataDir: deps.lostWorkDir, now: clockNow, ...factoryFetchOpt }) : null;
  // Also where the portal cannot wake Flo: the map's page says that the work stands still.
  const lostWork = isFactoryFlowRunner(flowRunner) ? new LostWork({
    dataDir: deps.lostWorkDir, now: clockNow, log: (line) => console.log(line),
    ready: () => Boolean(flowHook?.ready()),
    maps: async () => {
      const out: MapFacts[] = [], reads = new Map<string, Promise<FactoryAnswer | null>>();
      for (const productId of await deps.registry.listIds()) {
        const failed = (what: string, e: unknown) => console.log(`Lost work: ${what} could not be looked at (${e instanceof Error ? e.message : String(e)})`);
        try {
          for (const { mapId } of locks.list(productId)) {
            try {
              await lookAtWoken(productId, mapId, reads).catch((e) => failed(`whether the run Flo waits for on ${mapId} of ${productId} has ended`, e));
              const facts = await mapFacts(productId, mapId);
              if (!facts || typeof facts === 'string') continue;
              // What the check before found is only for the page: it may be over by now.
              facts.missed = await lookAtMissed(facts, reads).catch((e) => { failed(`what Flo missed on ${mapId} of ${productId}`, e); return undefined; });
              if (facts.missed) missed.set(`${productId}::${mapId}`, facts.missed); else missed.delete(`${productId}::${mapId}`);
              out.push(facts);
            } catch (e) { failed(`${mapId} of ${productId}`, e); }
          }
        } catch (e) { failed(productId, e); }
      }
      return out;
    },
    wake: (map, at, wrote) => wakeForMap(map, at, wrote),
  }) : null;
  /** Reads whether the agents Flo waits for on this map still work, each list once in a check round (`reads`), with the rights of someone of the team where the portal has no token. */
  const lookAtWoken = async (productId: string, mapId: string, reads: Map<string, Promise<FactoryAnswer | null>>): Promise<void> => {
    const key = `${productId}::${mapId}`, lock = locks.get(productId, mapId);
    if (!lock || !flowTurns.awaited(key, clockNow()).some((w) => !w.ended && !w.cancelled)) return;
    const runs = await runsReader(productId, lock, reads);
    if (runs) await lookAtAwaited({ turns: flowTurns, map: key, now: clockNow(), teamId: lock.flow.teamId, ...runs });
  };
  /** What Flo missed on the map, unless it is finished, waits for a person or is left alone. */
  const lookAtMissed = async (facts: MapFacts, reads: Map<string, Promise<FactoryAnswer | null>>): Promise<Missed | undefined> => {
    const { productId, mapId } = facts, key = `${productId}::${mapId}`, lock = locks.get(productId, mapId);
    if (!lostWork || !lock || ['finished', 'stopped', 'resting'].includes(lostWork.standing(facts).state)) return undefined;
    const looked = flowTurns.looked(clockNow()), runs = looked && await runsReader(productId, lock, reads);
    const found = runs && await lookForMissed({ map: key, flowRun: lock.flow.runId, teamId: lock.flow.teamId, stepAt: lostWork.watchOf(facts).step?.at, actedAt: lostWork.actedAt(facts), ...looked, ...runs });
    if (found?.kind === 'stopped') {
      lostWork.stop(facts, found.at, found.by);
      return undefined;
    }
    return (lostWork.standing(facts).state !== 'person' && found) || undefined;
  };
  /** How the factory's lists of runs are read for a map. Null when nobody's rights are there to read them with. */
  const runsReader = async (productId: string, lock: MapLock, reads: Map<string, Promise<FactoryAnswer | null>>) => {
    if (!factoryUrl || !isFactoryFlowRunner(flowRunner)) return null;
    const product = serviceToken?.() ? null : await deps.registry.get(productId);
    const auth = serviceToken?.() ? SERVICE_READER : product && (rightsFor(product, lock.flow.startedBy) ?? demoViewer(product));
    const client = new FactoryClient({ factoryUrl, sessions, serviceToken, ...factoryFetchOpt });
    const grant = auth && client.readerGrant(auth);
    return grant ? { agentId: (role: string) => flowRunner.flowAgentId.replace(/flow$/, role), read: (path: string) => {
      const as = `${auth.sessionId} ${path}`, known = reads.get(as) ?? client.read(auth.sessionId, grant, path);
      reads.set(as, known);
      return known;
    } } : null;
  };
  const wakeForMap = ({ productId, mapId, flow }: MapFacts, at: string, wrote?: Wrote): Promise<WakeAnswer> => productLock.run(productId, async () => {
    const [lock, product] = [locks.get(productId, mapId), await deps.registry.get(productId)];
    // A person's go, or a repo that is being set up, comes first.
    if (!lock || !product || lock.flow.runId !== flow.runId || goInFlight.has(`${productId}::${mapId}`) || githubRepoSetup?.busy(productId)) return { kind: 'not-sent' as const };
    let input: Record<string, unknown>;
    // What somebody wrote to her counts as the team's word, as a go does: what waited for them is settled.
    const goAt = wrote?.at ?? lock.flow.goAt;
    try {
      input = goAgainInput({
        product, mapId, revision: lock.revision, approvedBy: lock.approvedBy, approvedRole: lock.role, lockedAt: lock.lockedAt,
        data: approvedMaps(productId).find((m) => m.mapId === mapId)?.data, by: lock.flow.startedBy, at: goAt, ...(wrote ? { wrote } : {}),
      });
    } catch { return { kind: 'refused' as const, why: 'what the portal has to tell her could not be put together' }; }
    const team = await productTeams?.known(productId) ?? {};
    if (team.wait) return { kind: 'refused' as const, why: team.wait[0]!.toLowerCase() + team.wait.slice(1).replace(/\.$/, '') };
    const answer = await flowHook!.wake(input, `go-again:${productId}:${mapId}:r${lock.revision}:${at}`, team.teamId);
    if (answer.kind !== 'started' || !answer.runId) return answer;
    const started: FlowRunRecord = applyRunState({
      runId: answer.runId, state: 'queued', progress: '', startedBy: lock.flow.startedBy, purpose: 'map-handoff', again: true, ...(goAt ? { goAt } : {}), ...(team.teamId ? { teamId: team.teamId } : {}),
    }, { state: answer.state ?? 'QUEUED' }, (flowRunner as FactoryFlowRunner).flowAgentId, clockNow());
    locks.setFlow(productId, mapId, started);
    // The go is recorded on the product too, unless Flo was started for something else since.
    if (product.flowRun?.purpose === 'map-handoff' && product.flowRun.runId === flow.runId) await deps.registry.recordFlowRun(productId, started);
    return answer;
  });
  /** Flo looks again at each pull request of hers that a product's sdlc.yaml waits for, when a look is due. */
  const lookAtSdlcPulls = async (): Promise<void> => {
    if (!flowHook?.ready() || flowHook.broken()) return;
    for (const productId of await deps.registry.listIds()) {
      try {
        await productLock.run(productId, async () => {
          const p = await deps.registry.get(productId);
          const pull = p?.sdlcPull;
          const look = pull && dueLook(pull, clockNow());
          // Without a service credential nobody reads a look until somebody opens the product, so that one does not hold up the next.
          const unread = !serviceToken?.() && Object.keys(p?.flowRun?.onboarding ?? {}).join() === 'sdlcFor';
          if (!p || !look || !p.repos.length || !sdlcWanted(p) || (isGoing(p) && !unread) || githubRepoSetup?.busy(productId)) return;
          const { trouble: _before, ...kept } = pull;
          // Noted before it is sent. The factory starts one run for one key, also when a second portal asks.
          await deps.registry.recordSdlcPull(productId, { ...kept, looks: look });
          const by = p.flowRun?.startedBy ?? p.techLead;
          const team = await productTeams?.known(productId) ?? {};
          const answer: WakeAnswer & { state?: string } = team.wait ? { kind: 'refused', why: team.wait[0]!.toLowerCase() + team.wait.slice(1).replace(/\.$/, '') }
            : await flowHook.wake(sdlcLookInput(p, by), `sdlc-look:${productId}:${pull.since}:${look}`, team.teamId);
          if (answer.kind === 'refused') return void await deps.registry.recordSdlcPull(productId, { ...kept, looks: look, trouble: answer.why });
          if (answer.kind !== 'started' || !answer.runId) return;
          await deps.registry.recordFlowRun(productId, applyRunState({
            runId: answer.runId, state: 'queued', progress: '', startedBy: by, purpose: 'onboarding', onboarding: { sdlcFor: productId }, ...(team.teamId ? { teamId: team.teamId } : {}),
          }, { state: answer.state ?? 'QUEUED' }, (flowRunner as FactoryFlowRunner).flowAgentId, clockNow()));
        });
      } catch (e) { console.log(`sdlc.yaml: the pull request of ${productId} could not be looked at (${e instanceof Error ? e.message : String(e)})`); }
    }
  };
  /** When Flo looks next at the pull request the product's sdlc.yaml waits for. */
  const sdlcLook = (p: Product): SdlcLook => {
    if (!flowHook?.ready() || flowHook.broken()) return { off: true };
    const at = p.sdlcPull && nextLook(p.sdlcPull);
    return at === undefined ? {} : { at, now: clockNow() };
  };
  /** What goes on with the map and what the portal does about it, for its page. */
  const watchOf = async (productId: string, mapId: string): Promise<MapWatchView | MapBlockedView | null> => {
    const facts = lostWork ? await mapFacts(productId, mapId) : null;
    if (!lostWork || !facts) return null;
    if (typeof facts === 'string') return { blocked: facts };
    const broken = Boolean(flowHook?.broken());
    return { standing: lostWork.standing(facts), wakes: Boolean(flowHook?.ready()) && !broken, broken, github: githubWebOrigin(), now: clockNow() };
  };
  /** An agent asked or said something about these maps: the one that is named, that of an epic, or those of the stories. */
  const heard = async (productId: string, about: { map?: string; epics?: number[]; stories?: unknown[] }): Promise<void> => {
    if (!lostWork) return;
    try {
      const maps = new Set<string>();
      if (about.map) maps.add(about.map);
      if (about.epics?.length) for (const l of locks.list(productId)) if (l.epicIssue && about.epics.includes(l.epicIssue)) maps.add(l.mapId);
      if (about.stories?.length) {
        const repos = (await deps.registry.get(productId))?.repos ?? [];
        const known = knownStories(stories, productId, demoRecords.get(productId));
        const keys = new Set(about.stories.map((s) => keptStory(s, repos, known)));
        for (const l of currentRecords(demoRecords.get(productId), approvedMaps(productId)).links) if (keys.has(l.story)) maps.add(l.map);
      }
      for (const mapId of maps) if (locks.get(productId, mapId)) lostWork.hear({ productId, mapId });
    } catch (e) { console.log(`Lost work: a call about ${productId} was not noted (${e instanceof Error ? e.message : String(e)})`); }
  };
  /** A person's go on this approved map counts. It is given once: from then on the portal keeps the work going (docs/flow-handoff.md, "Lost wakes").
   * A go that the factory did not take counts only when the portal can start Flo itself. */
  const wasTold = (lock: MapLock): boolean => Boolean(lock.flow.runId) || ((lock.flow.state === 'unknown' || Boolean(lock.flow.later)) && Boolean(flowHook?.ready()));
  /** Models and prices for an estimate, read as the person who asks. */
  const estimateSource = (sessionId: string) => {
    if (!factoryUrl) return undefined;
    const client = new FactoryClient({ factoryUrl, sessions, ...factoryFetchOpt });
    const grant = client.grant(sessionId);
    return factoryPrices(grant ? (path) => client.read(sessionId, grant, path) : null);
  };
  // With a factory configured, a submitted PRD starts Archie in the factory (docs/archie-intent-map.md).
  // The local stand-in drafts the map itself only when no factory is configured.
  const archieRunner: FactoryArchieRunner | null = deps.archieRunner ?? (factoryUrl
    ? new FactoryArchieRunner({
      archieAgentId: archieAgentIdFromEnv(process.env, factoryUrl), findInstalled: !agentIdIsExplicit(process.env, 'archie'), known: knownFleet, factoryUrl, sessions, ...factoryFetchOpt,
      startAttempts, ...(serviceToken ? { serviceToken } : {}), ...(productTeams ? { teams: productTeams } : {}),
      ...(deps.intentMapUpdater ? { intentMapUpdater: deps.intentMapUpdater } : {}),
    })
    : null);
  // Only where the run checks run, because they start him: a page that is looked at starts nothing.
  const again = Boolean(archieRunner && factoryUrl && deps.runChecks && deps.runChecks.intervalMs > 0);
  /** Who of a team looked at a product last, in memory: the checks can start Archie again with that person's rights. */
  const lookedAt = new Map<string, string>();
  /** Who of a team looked at a product's demos last. Only for reading runs and what they cost: such a look starts nothing. */
  const demoViewers = new Map<string, string>();
  const demoViewer = (product: Product): FlowRunAuthorization | null => {
    const s = sessions.get(demoViewers.get(product.productId) ?? '');
    return s?.factoryGrant && isProductMember(product, s.principal) ? { principal: s.principal, sessionId: s.id } : null;
  };
  /** PRDs that were given when a product was made, until its repo is ready. */
  const waitingPrds = new WaitingPrdStore({ dataDir: deps.lostWorkDir });
  const prdSending = new Set<string>();
  /** Archie reads the repos, so a PRD waits for them. Without a factory there is nothing to wait for. */
  const repoReady = (p: Product): boolean => !archieRunner || (p.repos.length > 0 && !p.reposToProve?.length);
  /**
   * Sends the PRD that waits for a product, once. `asks` is the person who asks for it now; without one it is sent with the
   * rights of the person who gave it, while they are signed in. Never from a look at a page.
   */
  const sendWaitingPrd = async (productId: string, asks?: FlowRunAuthorization): Promise<void> => {
    const waits = waitingPrds.get(productId);
    if (!waits || prdSending.has(productId) || (waits.problem && !asks)) return;
    prdSending.add(productId);
    try {
      const product = await deps.registry.get(productId);
      if (!product) return waitingPrds.remove(productId);
      // A PRD reached Archie since: this one, sent by a portal that stopped before it noted that, or a newer one.
      const last = archieRuns.latestForProduct(productId);
      if (last && last.state !== 'failed' && last.submittedAt >= waits.at) return waitingPrds.remove(productId);
      if (!repoReady(product)) return;
      let by: FlowRunAuthorization | null = asks ?? null;
      if (!by) {
        const own = sessions.signedIn?.(waits.by);
        if (archieRunner && (!own?.factoryGrant || !isProductMember(product, own.principal))) return;
        by = { principal: waits.by, sessionId: own?.id ?? '' };
      }
      const input = { prd: waits.prd, ...(waits.file ? { file: waits.file } : {}) };
      const failed = (why: string): void => { if (waitingPrds.get(productId) === waits) waitingPrds.put({ ...waits, problem: why }); };
      try {
        if (!archieRunner) publishAfterSubmit({ intake, drafts, revisions, productId, productName: product.name, actor: by.principal, ...input });
        else {
          const { run } = await submitPrdToFactoryArchie({ intake, runs: archieRuns, runner: archieRunner, product, actor: by.principal, sessionId: by.sessionId, ...input });
          // One that the portal tries again by itself counts as sent.
          if (run.state === 'failed') return failed(run.failure ?? run.progress);
        }
        if (waitingPrds.get(productId) === waits) waitingPrds.remove(productId);
      } catch (err) {
        const e = err as { errors?: string[]; message?: string };
        failed((e.errors ?? [e.message ?? 'error']).join(' '));
      }
    } finally {
      prdSending.delete(productId);
    }
  };
  const sendWaitingPrds = async (): Promise<void> => {
    for (const w of waitingPrds.list()) await sendWaitingPrd(w.productId);
  };
  const refreshArchie = (run: ArchieRunRecord, session: { principal: string; id: string }, productName: string) => {
    lookedAt.set(run.productId, session.id);
    return refreshArchieRun({ view: true, again, run, runner: archieRunner, auth: { principal: session.principal, sessionId: session.id }, intake, drafts, runs: archieRuns, revisions, locks, productName });
  };
  const refreshMapArchieRevisions = async (productId: string, mapId: string, session: { principal: string; id: string }, view = false) => {
    if (!archieRunner) return;
    lookedAt.set(productId, session.id);
    for (const record of archieRevisions.listForMap(productId, mapId)) {
      if (revisionPending(record) || record.state === 'unknown') await refreshArchieRevision({ view, again, record, runner: archieRunner, auth: { principal: session.principal, sessionId: session.id }, store: archieRevisions, revisions, locks, comments });
    }
  };
  /**
   * Whose rights Archie is started or read with when nobody asks now: the person who gave him the work, while signed in, else
   * who of the team looked at the product last.
   */
  const rightsFor = (product: Product, first: string): FlowRunAuthorization | null => {
    const s = [sessions.signedIn?.(first), sessions.get(lookedAt.get(product.productId) ?? '')].find((x) => x?.factoryGrant && isProductMember(product, x.principal));
    return s ? { principal: s.principal, sessionId: s.id } : null;
  };
  /** One start at a time for each map, whoever asks for it. */
  const aloneOnMap = async (key: string): Promise<() => void> => {
    while (archieSendInFlight.has(key)) await archieSendInFlight.get(key)!.catch(() => null);
    let release = () => {};
    const mine = new Promise<void>((resolve) => { release = resolve; });
    archieSendInFlight.set(key, mine);
    return () => { if (archieSendInFlight.get(key) === mine) archieSendInFlight.delete(key); release(); };
  };
  /** The record after a later try was asked for. Nothing was started and it can still work in a moment: it waits on, for an hour at most. */
  const afterStart = <T extends ArchieRunRecord | ArchieRevisionRecord>(run: T, started: ArchieStartResult): T => {
    const { agentId, later, ...fields } = started;
    if (later) {
      const since = run.again!.refused ?? new Date(clockNow()).toISOString();
      return clockNow() - Date.parse(since) < MOST_REFUSED_MS ? { ...run, again: { ...run.again!, refused: since } }
        : notAgain(run, `For an hour he could not be started again. ${started.failure ?? started.progress}`);
    }
    if (started.state === 'failed' && !started.runId) return notAgain(run, started.failure ?? started.progress);
    const { waits: _w, refused: _r, ...note } = run.again!;
    const next = { ...run, ...fields, again: note, archieAgentId: agentId ?? run.archieAgentId };
    return { ...next, progress: next.progress + againText(next) };
  };
  const tryOf = (id: string, note: Again, by: string): LaterTry => ({ note, by, key: `again-${createHash('sha256').update(`${id}:${note.after}`).digest('hex').slice(0, 32)}` });
  /** The PRDs he is being started again for at this moment, and whether the team started a new idea meanwhile. */
  const starting = new Map<string, { left?: true }>();
  const prdAgain = async (product: Product, sessionId: string): Promise<void> => {
    const run = archieRuns.get(sessionId);
    if (!run || !waitsForStart(run)) return;
    const store = (next: ArchieRunRecord) => { const saved = archieRuns.put(next); intake.setArchieReply(saved.sessionId, archieReplyText(saved, saved.productId)); };
    const prd = intake.get(sessionId)?.prd;
    if (!prd || archieRuns.latestForProduct(product.productId)?.sessionId !== sessionId) return store(notAgain(run, 'Another PRD was sent since.'));
    const authorization = rightsFor(product, run.submittedBy);
    if (!authorization) return;
    if (starting.has(sessionId)) return;
    const mine: { left?: true } = {};
    starting.set(sessionId, mine);
    try {
      const started = await archieRunner!.start({ product, prd, authorization, later: tryOf(sessionId, run.again!, run.submittedBy) });
      const now = archieRuns.get(sessionId);
      if (now && waitsForStart(now)) store(started.later && mine.left ? notAgain(now, NEW_IDEA) : afterStart(now, started));
    } finally { starting.delete(sessionId); }
  };
  const mapAgain = async (product: Product, id: string): Promise<void> => {
    const before = archieRevisions.get(id);
    if (!before || !waitsForStart(before)) return;
    const { productId, mapId } = before, release = await aloneOnMap(`${productId}::${mapId}`);
    try {
      const run = archieRevisions.get(id);
      if (!run || !waitsForStart(run)) return;
      // He may be at something else about this map, such as an older message that was sent again. This one waits for that.
      if (archieRevisions.listForMap(productId, mapId).some((r) => r.id !== id && !waitsForStart(r) && isUnfinished(r.state) && !isHeldUp(r)) || ((u) => u && u.id !== id)(archieRevisions.unconfirmed(productId, mapId, clockNow()))) return;
      const current = revisions.stored(productId, mapId).at(-1);
      if (locks.isLocked(productId, mapId)) return void archieRevisions.put(notAgain(run, 'The map is approved by now, so it stays as it is.'));
      if (!current || current.revision !== run.fromRevision) return void archieRevisions.put(notAgain(run, 'There is a newer revision of the map by now.'));
      const authorization = rightsFor(product, run.sentBy);
      if (!authorization) return;
      const on = { product, mapId, revision: current.revision, map: current.data, authorization, later: tryOf(id, run.again!, run.sentBy) };
      const turns = archieRevisions.talk(productId, mapId);
      const started = run.said === undefined ? await archieRunner!.startRevision({ ...on, comments: comments.byIds(productId, run.commentIds) })
        : await archieRunner!.startTalk({ ...on, id, summary: confirmedFor(productId, mapId), chat: talkFor(turns.slice(0, turns.findIndex((t) => t.id === id) + 1)) });
      const now = archieRevisions.get(id);
      if (now && waitsForStart(now)) archieRevisions.put(afterStart(now, started));
    } finally { release(); }
  };
  /**
   * Archie's runs that ended without what was asked for are started again (intake/again.ts). Without a service credential the
   * checks cannot read his runs, so they are read here with the rights of the person they are for, while that one is signed in.
   */
  const archieAgain = async (): Promise<void> => {
    for (const productId of await deps.registry.listIds()) {
      try {
        const work = [
          ...archieRuns.listForProduct(productId).filter((r) => r.runner === 'factory').map((run) => ({ run, by: run.submittedBy, read: (auth: FlowRunAuthorization) => refreshArchieRun({ run, runner: archieRunner, auth, intake, drafts, runs: archieRuns, revisions, locks, productName: productId, again }) as Promise<unknown>, start: (p: Product) => prdAgain(p, run.sessionId) })),
          ...archieRevisions.listForProduct(productId).map((run) => ({ run, by: run.sentBy, read: (auth: FlowRunAuthorization) => refreshArchieRevision({ record: run, runner: archieRunner, auth, store: archieRevisions, revisions, locks, comments, again }) as Promise<unknown>, start: (p: Product) => mapAgain(p, run.id) })),
        ].filter(({ run }) => isUnfinished(run.state) || run.state === 'unknown');
        const product = work.length ? await deps.registry.get(productId) : null;
        if (!product) continue;
        for (const w of work) {
          const auth = waitsForStart(w.run) || serviceToken?.() ? null : rightsFor(product, w.by);
          if (auth) await w.read(auth);
          await w.start(product);
        }
      } catch (e) { console.log(`Archie: what he has to do again for ${productId} could not be started (${e instanceof Error ? e.message : String(e)})`); }
    }
  };
  /** The revision of an epic map that counts: the approved one, or the latest. */
  const shownRevision = (productId: string, mapId: string, data: unknown) => {
    const all = revisions.list(productId, mapId, data), lock = locks.get(productId, mapId);
    return lock ? all.find((r) => r.revision === lock.revision) ?? { ...all.at(-1)!, revision: lock.revision } : all.at(-1)!;
  };
  /** What Archie is at on this map, or may be; empty when it waits for the team. */
  const archieAt = (productId: string, mapId: string): string => {
    const at = archieRunner && archieRevisions.busy(productId, mapId);
    if (at) return `Archie is working on ${at.said === undefined ? 'the comments' : 'a message'} about this map. That takes some minutes, and can bring a new revision. Do not send it again.${againText(at)}`;
    return archieRunner && archieRevisions.unconfirmed(productId, mapId, clockNow()) ? 'The factory has not said yet whether Archie started on what was sent about this map. Do not send it again; ask again in a moment.' : '';
  };
  /** The talk with Archie on an epic map, as it is stored now. */
  const talkNow = (product: Product, mapId: string) => talkView({
    productId: product.productId, mapId, revision: revisions.stored(product.productId, mapId).at(-1)?.revision ?? 1, locked: locks.isLocked(product.productId, mapId),
    turns: archieRevisions.talk(product.productId, mapId), busy: archieRevisions.busy(product.productId, mapId), map: revisions.stored(product.productId, mapId).at(-1)?.data,
    heldUp: archieRevisions.listForMap(product.productId, mapId).findLast((r) => r.said === undefined && isHeldUp(r)),
    unconfirmed: archieRevisions.unconfirmed(product.productId, mapId, clockNow()), teamId: product.factoryTeam?.id,
  });
  /** What the person confirmed in the chat with Flo, when the map was drawn from that. */
  const confirmedFor = (productId: string, mapId: string): string | undefined => {
    const drawn = drafts.history(productId).filter((d) => d.maps.some((m) => !m.kept && draftMapId(m.epicNumber) === mapId)).sort((a, b) => a.revision - b.revision).at(-1);
    const run = drawn && archieRuns.listForProduct(productId).findLast((r) => r.draftRevision === drawn.revision);
    return run && ideaChats.list(productId).flatMap((c) => c.summaries).find((s) => s.archieSession === run.sessionId)?.givenToArchie;
  };
  /** The chats with Flo about an idea. Only with a factory: without one there is no Flo to ask. */
  const ideas = isFactoryFlowRunner(flowRunner) && archieRunner ? new IdeaChats({
    store: ideaChats, flow: flowRunner, product: (id) => deps.registry.get(id),
    // The same one at a time as for a PRD, and like one sent by hand it takes the place of the PRD that is kept.
    toArchie: async (product, prd, auth, before) => {
      if (prdSending.has(product.productId)) throw new ChatError(409, 'prd_being_sent', PRD_BEING_SENT);
      prdSending.add(product.productId);
      try {
        const sent = await submitPrdToFactoryArchie({ intake, runs: archieRuns, runner: archieRunner, product, actor: auth.principal, sessionId: auth.sessionId, prd, chat: { before } });
        if (sent.run.state !== 'failed') waitingPrds.remove(product.productId);
        return sent;
      } finally {
        prdSending.delete(product.productId);
      }
    },
    archieRun: (sessionId) => archieRuns.get(sessionId),
    /** The team starts a new idea: what a held-up run of the old one brings later is not used. */
    leaveArchie: (sessionId) => {
      const run = archieRuns.get(sessionId);
      // The factory is starting him for it right now: that run is kept and shown like any other that goes on.
      const now = starting.get(sessionId);
      if (now) return void (now.left = true);
      if (run && waitsForStart(run)) return void archieRuns.put(notAgain(run, NEW_IDEA));
      if (!run || !isHeldUp(run)) return;
      const why = `Archie's run ${run.runId} was held up, and the team started a new idea.`;
      archieRuns.put({ ...run, state: 'failed', progress: why, failure: why });
    },
    now: clockNow,
  }) : null;
  const ideaView = (product: Product) => ideaChatView(product, ideas!.current(product.productId), {
    chats: ideas!, archieRun: (sessionId) => archieRuns.get(sessionId),
    mapsOf: (run) => {
      const draft = drafts.history(run.productId).find((d) => d.revision === run.draftRevision);
      if (!draft) return [];
      const href = (mapId: string) => `/ui/products/${run.productId}/maps/${mapId}`;
      // The address shows the map as it is now, so it has the name it has now.
      const titleNow = (mapId: string, json: (typeof draft.maps)[number]['json']) => ((revisions.has(run.productId, mapId) ? shownRevision(run.productId, mapId, json).data : json) as typeof json).epic?.title ?? mapId;
      return [...(draft.initiative ? [{ title: draft.initiative.initiative?.title ?? draft.prdTitle, href: href('initiative') }] : []),
        ...draft.maps.filter((m) => !m.kept).map((m) => ({ title: titleNow(draftMapId(m.epicNumber), m.json), href: href(draftMapId(m.epicNumber)) }))];
    },
  });
  const refreshProductArchieRuns = async (productId: string, session: { principal: string; id: string }, productName: string) => {
    for (const run of archieRuns.listForProduct(productId)) {
      if (run.runner === 'factory' && (isUnfinished(run.state) || run.state === 'unknown')) await refreshArchie(run, session, productName);
    }
  };
  // Guided setup creates each fleet agent's GitHub App from the factory's manifest (map demo d8; docs/guided-setup.md,
  // "Guided setup creates each fleet agent's GitHub App"). Only on a portal pointed at a factory that knows its own
  // public address, which GitHub sends the fleet admin back to.
  // It lives as long as the portal, so GitHub's return finds the setup this session started.
  const setupReads = new SharedReads();
  const thanosChecks = new SharedReads();
  /** Whose rights were used for what a product needs in the agents' policies, so that looking at a product does not ask the factory each time. */
  const jobsTried = new Map<string, number>();
  const appSetupFactory = factoryUrl ? new FactoryReadiness({ factoryUrl, sessions, known: knownFleet, reads: setupReads, ...factoryFetchOpt }) : null;
  const fleetApprovals = appSetupFactory ? new FleetApprovals({ factory: appSetupFactory, factoryUrl, forget: (sessionId) => setupReads.forget(sessionId + ' '), dataDir: deps.lostWorkDir }) : null;
  const publicBase = (deps.publicUrl ?? factorySignIn?.publicBase ?? process.env.PORTAL_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const githubAppSetup = appSetupFactory && usablePublicBase(publicBase, normalizeBasePath(deps.basePath)) ? new GitHubAppSetup({ readiness: appSetupFactory, publicBase }) : null;
  const registrationApp = appSetupFactory && usablePublicBase(publicBase, normalizeBasePath(deps.basePath)) ? new RegistrationApp({ factory: appSetupFactory, publicBase }) : null;
  const githubRepoSetup = appSetupFactory && usablePublicBase(publicBase, normalizeBasePath(deps.basePath)) ? new GitHubRepoSetup({ factory: appSetupFactory, publicBase, busyPauseMs: deps.busyPauseMs }) : null;
  /** Held while a product is read again and Flo is started for it, or its repo's name is changed. */
  const productLock = new ProductLock();
  const REPO_BUSY = 'The product\'s repo is being set up on GitHub now, so nothing was changed. Try again in a few minutes.';
  const publicOrigin = originOrNone(publicBase);
  /** The portal's address as people open it. Without a set one (development) it is the one that was asked. */
  const portalAddress = (req: IncomingMessage): string => publicBase || `http://${/^[\w.:[\]-]+$/.test(req.headers.host ?? '') ? req.headers.host : 'localhost'}${normalizeBasePath(deps.basePath)}`;
  /** Where the person does what an AI may not do for them. */
  const personLink = (req: IncomingMessage, url: URL): string => {
    const p = url.pathname;
    const product = /^\/ui\/products\/[^/]+(?:\/github)?/.exec(p)?.[0];
    const path = [GITHUB_APP_START_PATH, GITHUB_APP_CALLBACK_PATH, REGISTRATION_APP_START_PATH, REGISTRATION_APP_CALLBACK_PATH].includes(p) ? GITHUB_APPS_PAGE : p === GITHUB_REPO_CALLBACK_PATH ? '/ui/products'
      : req.method === 'GET' ? p + url.search : p.startsWith(`${AI_PAGE_PATH}/`) ? AI_PAGE_PATH : product ?? p;
    return portalAddress(req) + path;
  };
  const basePath = normalizeBasePath(deps.basePath);
  const flowClient = Buffer.from(rewriteDocument(FLOW_CLIENT, basePath), 'utf8');
  const flowClientGzip = gzipSync(flowClient);
  const flowClientTag = `"${createHash('sha256').update(flowClient).digest('base64url').slice(0, 22)}"`;
  /** What the request log says about each request: the address as the access table names it, never the ids in it. */
  const routes = new WeakMap<IncomingMessage, string>();
  const requestIds = new WeakMap<IncomingMessage, string>();
  const headers = securityHeaders({
    scripts: portalScripts(), scriptsAsTheyAre: skillPageScripts(), basePath: normalizeBasePath(deps.basePath), formTargets: [githubWebOrigin()], https: publicOrigin.startsWith('https:'),
  });
  // Guided setup sets the fleet budget (map demo d9; docs/guided-setup.md, "Guided setup sets the fleet budget").
  const fleetBudget = appSetupFactory ? new FleetBudget(appSetupFactory) : null;
  const fleetModels = appSetupFactory ? new FleetModels(appSetupFactory) : null;
  const logError = (req: IncomingMessage, err: unknown) =>
    deps.log?.(errorEntry(err, { id: requestIds.get(req) ?? '', method: req.method ?? '', route: routes.get(req) ?? '' }));
  const fairUse = deps.fairUse === undefined ? new FairUse() : deps.fairUse;
  /** Counts a request against its sender's fair use, or throws TooManyRequestsError. */
  const countUse = (req: IncomingMessage, res: ServerResponse, who: User, file: boolean): void => {
    if (!fairUse) return;
    if (req.method === 'GET' || req.method === 'HEAD') return fairUse.take(who, { requests: 1 });
    // A body over the portal's limit is thrown away, so no more than the limit counts. One that is sent in pieces does not
    // say its size: the most it can be is counted first, and what it was not is given back at the end.
    const pieces = req.headers['transfer-encoding'] !== undefined;
    const length = pieces ? Infinity : Number(req.headers['content-length'] ?? 0) || 0;
    // A file is read and thrown away, and only its text is kept, so what is larger than any other body counts by itself.
    const [bytes, files] = [Math.min(length, MAX_BODY_BYTES), file ? Math.max(0, Math.min(length, MAX_PRD_BODY_BYTES) - MAX_BODY_BYTES) : 0];
    fairUse.take(who, { requests: 1, changes: 1, bytes, ...(files ? { files } : {}) });
    if (!pieces) return;
    let read = req.readableLength; // what came with the headers is here already
    const push = req.push.bind(req);
    req.push = (chunk: Buffer | null, encoding?: BufferEncoding) => { read += chunk?.length ?? 0; return push(chunk, encoding); };
    res.once('close', () => {
      fairUse.giveBack(who, 'bytes', Math.max(0, MAX_BODY_BYTES - read));
      if (files) fairUse.giveBack(who, 'files', Math.min(files, Math.max(0, MAX_PRD_BODY_BYTES - read)));
    });
  };
  /** Whose file is read: the time it takes counts for their fair use, whether it is large or small. */
  const fileSender = (person: string): PrdFileSender => {
    const who: User = { kind: 'person', id: person };
    return {
      id: person,
      take: (seconds) => {
        try { fairUse?.take(who, { reading: seconds }); } catch (err) {
          throw err instanceof TooManyRequestsError ? new PrdFileError(err.code, err.message, 429, err.retryAfter) : err;
        }
      },
      giveBack: (seconds) => fairUse?.giveBack(who, 'reading', seconds),
    };
  };
  const setupLimitMs = deps.setupLimitMs ?? SETUP_LIMIT_MS;
  const trackedRuns = portalRuns({
    registry: deps.registry, locks, archieRuns, archieRevisions,
    flow: isFactoryFlowRunner(flowRunner) ? flowRunner : null,
    archie: archieRunner,
    finishRun: (run) => refreshArchieRun({ again, run, runner: archieRunner, auth: SERVICE_READER, intake, drafts, runs: archieRuns, revisions, locks, productName: run.productId }),
    ...(ideas ? { ideas: { store: ideaChats, read: (productId: string) => ideas.refresh(productId, SERVICE_READER, 'check') } } : {}),
    finishRevision: (record) => refreshArchieRevision({ again, record, runner: archieRunner, auth: SERVICE_READER, store: archieRevisions, revisions, locks, comments }),
  });
  // What runs cost, from the factory's ledger (docs/flow-handoff.md, section 7).
  const costReader = factoryUrl && serviceToken ? new FactoryClient({ factoryUrl, sessions, serviceToken, ...factoryFetchOpt }) : null;
  /** Whose rights the ledger is read with: the portal's own token, else the sign-ins of the products' teams. What is read is only stored, each run for its own product. */
  const costReaders = async function* (): AsyncGenerator<FlowRunAuthorization> {
    if (serviceToken?.()) return yield SERVICE_READER;
    const tried = new Set<string>();
    for (const productId of await deps.registry.listIds()) {
      const product = await deps.registry.get(productId);
      for (const id of product ? [product.techLead, ...(product.team ?? []).map((m) => m.id)] : []) {
        const auth = rightsFor(product!, id);
        if (auth && !tried.has(auth.sessionId)) { tried.add(auth.sessionId); yield auth; }
      }
      const viewer = product && demoViewer(product);
      if (viewer && !tried.has(viewer.sessionId)) { tried.add(viewer.sessionId); yield viewer; }
    }
  };
  const factoryCosts = costReader && deps.factoryCosts?.agents.size ? new FactoryCosts({
    ...deps.factoryCosts,
    canRead: () => Boolean(serviceToken!()) || Boolean(sessions.signedIn && deps.runChecks!.intervalMs > 0),
    ...(serviceToken!() ? {} : { signedIn: async () => !(await costReaders().next()).done }),
    read: async (path) => {
      let answer: FactoryAnswer | null = null;
      for await (const auth of costReaders()) {
        const grant = costReader.readerGrant(auth);
        answer = grant ? await costReader.read(auth.sessionId, grant, path) : null;
        // A sign-in that is over, or may not read this, does not keep somebody else's from being used.
        if (answer && answer.status !== 401 && answer.status !== 403) break;
      }
      return answer;
    },
    known: async (runId) => {
      const row = await runCosts.getByRunId(runId);
      if (row) return row;
      const started = (await trackedRuns()).find((t) => t.run.runId === runId);
      return started ? { productId: started.productId } : null;
    },
    record: async (run) => {
      const row = await recordMeasured(stories, runCosts, run);
      if (!run.final || !(await costStateFor()).ns) return;
      if ((await deps.registry.get(row.productId))?.costCenter) await chargeRun(row);
      else console.log(`Run costs: run ${row.runId} is not charged, because product ${row.productId} has no cost center`);
    },
    log: (line) => console.log(line),
  }) : null;
  /** An agent says what a run was for. False: the run is another product's. */
  const sayRanFor = async (productId: string, runId: string, place: { story?: string; phase?: number; round?: number }): Promise<boolean> => {
    const said = placeSaid(stories, productId, place);
    if (!(await factoryCosts!.report(runId, { productId, ...said }))) return false;
    await runCosts.describe(runId, said);
    return true;
  };
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    // Counted from the start of the request, so asking whether the person is a fleet admin is inside it.
    const setupDeadline = new Deadline(setupLimitMs);
    try {
      // A path the portal cannot parse, such as `//` or `///`, is an unknown path: 404, not a server error
      // (docs/guided-setup.md, "A malformed path or a body that is not JSON gets a 4xx, not a server error").
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://portal.local');
      } catch {
        return send(res, 404, { error: 'not_found' });
      }
      // This address holds GitHub's one-time code, so no answer to it, of any kind, passes it on.
      if (url.pathname === GITHUB_REPO_CALLBACK_PATH) res.setHeader('referrer-policy', 'no-referrer');
      // Health check for the factory and the image's HEALTHCHECK: no sign-in, no data read.
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/healthz') { routes.set(req, '/healthz'); return send(res, 200, { ok: true }); }
      // Whether to send the portal work: not while it is stopping, and not when it cannot write its data folder.
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/readyz') {
        routes.set(req, '/readyz');
        const ready = await (deps.ready?.() ?? true);
        return send(res, ready ? 200 : 503, { ready });
      }
      const parts = url.pathname.split('/').filter(Boolean);
      // On a factory the factory says which agent is calling. Such a request is that agent's and nobody else's: a person's
      // sign-in on the same request is not looked at, so an agent never passes for a person or a fleet admin.
      const caller = await agentAssertions?.callerOf(req) ?? null;
      // A person's own AI: the request is judged as that person's, whatever cookie is on it.
      const aiToken = caller ? null : aiTokenOf(req);
      const ai = aiToken ? aiAccess.find(aiToken) : null;
      if (ai) actUnder(req, ai.sessionId);
      const session = caller || (aiToken && !ai) ? null : sessionFromRequest(sessions, req);
      // On a portal pointed at a factory, links to the old registration form at `/` lead to guided setup instead
      // (`/ui/setup` sends a person who is not a fleet admin on to product onboarding).
      const guidedLinks = (page: string) => (factoryUrl ? page.replaceAll('href="/">', 'href="/ui/setup">') : page);
      const html = (r: ServerResponse, status: number, page: string, headers: Record<string, string | string[]> = {}) =>
        sendPage(r, status, guidedLinks(session && !page.includes('<h1>Sign in</h1>') ? withActsForYou(withSignOut(withNotice(page, teamsNotice), session.principal), actsForYouLine(aiAccess.list(session.principal), req.method === 'GET' ? url.pathname + url.search : '/ui/setup')) : page), headers);
      /** For a fleet admin: new products are paused, or Flo and Archie can remember now (docs/factory-teams.md). */
      let teamsNotice = '';
      const notDrawn = (q: IncomingMessage, r: ServerResponse, err: MapDrawError, back: string) => {
        logError(q, err);
        const { status, page, headers } = mapNotDrawn(err, back);
        return html(r, status, page, headers);
      };
      // A large page is sent compressed, with the base path already in it.
      const sendPage = (r: ServerResponse, status: number, page: string, headers: Record<string, string | string[]>) => {
        if (page.length < MIN_GZIP_CHARS || !acceptsGzip(req) || headers.location) return sendHtml(r, status, page, headers);
        const cookies = headers['set-cookie'];
        if (cookies) return sendHtml(r, status, page, headers);
        r.writeHead(sentStatus(status), { 'content-type': 'text/html; charset=utf-8', ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
        r.end(gzipSync(rewriteDocument(page, basePath)));
      };
      // Every address is closed unless the access table opens it, and the table is checked before any handler runs
      // (access-policy.ts; docs/portal-sign-in.md, "Who may use each address").
      const matched = matchRoute(req.method ?? '', parts);
      if (!matched || (matched.rule.factoryOnly && !factoryUrl) || (matched.rule.onFactory && !agentAssertions)) return send(res, 404, { error: 'not_found' });
      const { rule, params } = matched;
      routes.set(req, rule.path);
      if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOriginWrite(req, publicOrigin)) {
        return send(res, 403, { error: 'cross_site_request', errors: ['a change must come from the portal\'s own pages'] });
      }
      // Signing in and out is the person's own, although these addresses are open to everybody.
      if (aiToken && parts[0] === 'auth') {
        return send(res, 403, { error: 'person_only', errors: ['Signing in and out of the portal is for the person, in their own browser. An AI ends its own access with POST /api/ai/end.'], url: portalAddress(req) + AI_PAGE_PATH });
      }
      if (aiToken && rule.access !== 'public') {
        if (!session) return send(res, 401, AI_ENDED);
        if (aiMay(rule, req.method ?? '') === 'person only') {
          return send(res, 403, { error: 'person_only', errors: ['Only the person can do this, in their own browser. Give them the link.'], url: personLink(req, url) });
        }
      }
      if (caller?.kind === 'invalid') return send(res, 401, { error: 'agent_assertion_invalid' });
      if (caller?.kind === 'other') return send(res, 403, { error: 'agent_not_in_fleet', errors: ['this agent is not one of the fleet\'s'] });
      // A signed-in person is judged as themselves; an agent credential counts only without a session.
      const agent = caller ? caller.agent : session ? null : agentCredentials.agentFor(req);
      if (rule.access !== 'public' && !session) {
        if (agent) {
          const may = rule.agents && (rule.agents.includes(agent as FleetAgent) || (!caller && rule.access !== 'agent'));
          if (!may) return send(res, 403, { error: 'agent_not_allowed', errors: ['an agent may not use this address'] });
        } else {
          const back = signInReturn(url, req);
          if (rule.access === 'page' || back.page) return html(res, 401, signInPage(back.to), { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
          return send(res, 401, SIGN_IN_FIRST);
        }
      }
      if (rule.access !== 'public' && (session || agent)) {
        try {
          countUse(req, res, session ? { kind: 'person', id: session.principal } : { kind: 'agent', id: String(agent) }, bringsPrd(req.method, parts));
        } catch (err) {
          if (!(err instanceof TooManyRequestsError)) throw err;
          const wait = { 'retry-after': String(err.retryAfter), 'cache-control': 'no-store' };
          if (rule.access === 'page') return html(res, 429, tooManyRequestsPage('', err.message), wait);
          return send(res, 429, { error: err.code, errors: [err.message], retryAfterSeconds: err.retryAfter }, wait);
        }
      }
      /** The factory does not accept this person's sign-in any more, so it has ended here too. */
      const signInEnded = (who: PortalSession): unknown => {
        void endSession(who);
        if (ai) return send(res, 401, { error: 'ai_access_ended', errors: ['The person\'s own sign-in has ended, so this access has too. Ask them whether you may sign in again, then start with POST /api/ai/sign-in.'] });
        const cookie = clearSessionCookie();
        const back = signInReturn(url, req);
        if (rule.access === 'page' || back.page) return sendHtml(res, 401, signInPage(back.to, 'Your sign-in has ended. Sign in again.'), { 'set-cookie': cookie });
        return send(res, 401, { ...SIGN_IN_FIRST, error: 'session_ended', message: 'your sign-in has ended; sign in again' }, { 'set-cookie': cookie });
      };
      if (session && rule.access !== 'public') {
        // An AI's requests do not keep the person signed in in their browser.
        if (!ai) sessions.touch?.(session.id);
        // One from before a restart also: what the person may do is never kept, and nobody asked since.
        const askAgain = Boolean(ai && aiAccess.checkDue(ai.id, AI_CHECK_MS)) || Boolean(sessions.unconfirmed?.(session.id));
        // Decisions and admin changes are taken only for someone the factory still knows as this person.
        const decision = rule.confirm && req.method !== 'GET';
        const person = decision || askAgain ? await confirmPerson(session) : 'same';
        if (person === 'same') sessions.confirmed?.(session.id);
        if (person === 'same' && ai) aiAccess.checked(ai.id);
        if (person === 'ended') return signInEnded(session);
        if (person === 'unknown' && decision) {
          return send(res, 503, { error: 'identity_not_confirmed', errors: ['the Agent Factory could not be asked who you are, so nothing was changed. Try again in a moment.'] });
        }
      }
      // The fleet's opinionated defaults fill every empty defaulted setting; saved values stay as they are.
      const settings = withFleetDefaults(await adminStore.get());
      const ruleProduct = rule.access === 'product' || rule.access === 'member' || rule.access === 'team' ? await deps.registry.get(params.product ?? '') : null;
      // Asking whether someone is a fleet admin can mean asking the factory, so it is asked only where it matters: not for
      // sign-out and static files, not where only the product's people count, and not for a product's own member.
      const asksAdmin = rule.access === 'product'
        ? !(ruleProduct && session && isProductMember(ruleProduct, session.principal))
        : rule.testProductAdmin && ruleProduct?.fleetTest ? !(session && isProductMember(ruleProduct, session.principal))
        : !['public', 'member', 'team', 'agent'].includes(rule.access);
      const standing = session && asksAdmin ? await adminStanding(req) : 'no';
      const admin = standing === 'admin';
      /** For a refusal because someone is no fleet admin: whether that is not known, and then it has been answered. */
      const adminNotKnown = (): boolean => {
        if (standing === 'ended') signInEnded(session!);
        else if (standing !== 'unknown') return false;
        else if (rule.access === 'page') sendHtml(res, 503, setupProblemPage(ADMIN_NOT_KNOWN), { 'cache-control': 'no-store' });
        else send(res, 503, { error: 'identity_not_confirmed', errors: [ADMIN_NOT_KNOWN] });
        return true;
      };
      if (productTeams && session?.factoryGrant && req.method === 'GET' && (url.pathname === '/' || url.pathname.startsWith('/ui/'))) {
        const since = await productTeams.pausedSince(admin ? session : null);
        if ((since || await productTeams.memoryDue()) && (admin || await isAdmin(req))) teamsNotice = since ? pausedNoticeHtml(since) : MEMORY_NOTICE;
      }
      /** Whether the caller may use a product: an agent, a fleet admin, or a member of it. */
      const mayUse = (p: Product | null): boolean => Boolean(agent) || admin || Boolean(p && session && isProductMember(p, session.principal));
      if (rule.access === 'admin' && !admin) {
        if (adminNotKnown()) return;
        return send(res, 403, { error: 'forbidden', errors: [`only a fleet admin can ${rule.adminOnly ?? 'do this'}`] });
      }
      if (rule.access === 'agent' && !agent) return send(res, 403, { error: 'forbidden', errors: ['only a fleet agent can do this'] });
      if (rule.access === 'product' || rule.access === 'member' || rule.access === 'team') {
        // The same answer for a product that does not exist and for one the person is not on, so it tells neither apart.
        const p = ruleProduct;
        const who = session?.principal ?? '';
        const allowed = !p ? Boolean(rule.unregistered) && (admin || Boolean(agent))
          : rule.access === 'team' ? actorOnTeam(who, p.team ?? [])
          : rule.access === 'member' ? isProductMember(p, who) || (rule.testProductAdmin === true && Boolean(p.fleetTest) && admin)
          : mayUse(p) || (rule.costOwner === true && Boolean(p.costCenterOwner) && p.costCenterOwner === who);
        if (!allowed && adminNotKnown()) return;
        if (!allowed) return send(res, 404, { error: rule.refusal ?? 'product_not_found' });
      }
      // The factory signs which run is calling, so what that run costs can be counted for the product it asks about.
      if (agent && params.product) await heard(params.product, { map: params.map, epics: [Number(params.epic)] });
      if (caller?.kind === 'agent' && factoryCosts && params.product && await deps.registry.get(params.product)) await factoryCosts.seen(caller.run, params.product);
      /** What an AI says its person told it, for a decision the factory keeps with a reason. */
      let saidByPerson = '';
      if (ai && session && req.method !== 'GET' && req.method !== 'HEAD' && rule.access !== 'public' && rule.path !== MCP_PATH) {
        // Read here, so that the handler sees the same call without the AI's word that it was told to.
        if (bringsPrd(req.method, parts)) fileRequests.add(req);
        const text = await rawBody(req);
        // The person may have ended it while the rest of the call was on its way.
        if (!aiAccess.find(aiToken!)) return send(res, 401, AI_ENDED);
        const { toldByPerson, ...rest } = (text ? parseJsonBody(text) : {}) as Record<string, unknown>;
        // The list of what is left marks what the AI has to fill in like this.
        const left = [toldByPerson, rest].map(leftOpen).find(Boolean);
        if (left) return send(res, 400, { error: 'placeholder_left', errors: [`Fill in ${left} first. Nothing was changed.`] });
        readBodies.set(req, Object.keys(rest).length ? JSON.stringify(rest) : '');
        const at = callAt(req.method ?? '', parts);
        // Whether a repo's main branch gets protected is a decision wherever it is said.
        const isDecision = aiMay(rule, req.method ?? '') === 'when told' || Boolean(rest.protectBranch === true && at && WHAT[at.call.key]);
        const lacking = missingFields(at?.call.words.body, rest);
        const incomplete = { error: 'field_missing', errors: [`${lacking.join(' and ')} ${lacking.length === 1 ? 'is' : 'are'} needed, so nothing was changed. GET ${OPENAPI_PATH} says what each call takes.`] };
        if (!isDecision && lacking.length) return send(res, 400, incomplete);
        if (isDecision) {
          const told = typeof toldByPerson === 'string' ? toldByPerson.replace(/[\p{C}\s]+/gu, ' ').trim() : '';
          if (told.length < 10 || told.length > 500) {
            return send(res, 403, { error: 'person_must_tell', errors: ['This is the person\'s decision. Show them what would be approved and ask. When they tell you to in their own words, send the same call again with "toldByPerson" in the JSON body: what they told you to approve, in 10 to 500 characters.'] });
          }
          if (lacking.length) return send(res, 400, incomplete);
          if (findSecrets(told).length) return send(res, 400, { error: 'secret_rejected', errors: ['toldByPerson looks like it holds a secret, so nothing was changed. Leave it out.'] });
          // What is approved is described from the call itself. Without words for it, or without a record, nothing is
          // approved: an error here ends the request.
          const describe = at && WHAT[at.call.key];
          if (!describe) throw new Error(`no words for what ${req.method} ${rule.path} approves`);
          const saved = url.pathname === '/portal-api/fleet-settings' || url.pathname === '/api/admin/settings' ? withoutFleetDefaults(settings)
            : url.pathname === '/portal-api/fleet-approvals' ? { words: fleetApprovals?.words(rest.list) ?? '' }
            : parts[1] === 'products' && parts[3] === 'config' ? (await deps.configs.latest(params.product ?? ''))?.overrides ?? {} : undefined;
          const body = saved && parts[3] !== 'config' && parts[1] !== 'fleet-approvals' ? withoutFleetDefaults(rest) : rest;
          const what = describe({ path: at.path, body: body as Record<string, unknown>, ...(saved ? { saved: saved as Record<string, unknown> } : {}) });
          saidByPerson = told;
          const product = params.product ?? params.id;
          const record = aiRecords.begin({ person: session.principal, ai: ai.name, what, told, call: `${req.method} ${url.pathname}`, ...(product ? { product } : {}) });
          res.once('finish', () => { try { aiRecords.finish(record, res.statusCode); } catch (err) { logError(req, err); } });
        }
      }
      // The grooming command-line tool may be changing the approvals. A change waits for it here, and other requests are
      // answered meanwhile.
      // Who is on the team and what the approval rule says are read again after the wait, just before the change.
      const changeApprovals = <T>(productId: string, change: (now: { team: TeamMember[]; approval_rule: { roles: string[] } }) => T): Promise<T> => {
        let now = { team: [] as TeamMember[], approval_rule: { roles: [] as string[] } };
        return approvals.whenFree(() => change(now), 3_000, async () => {
          const latest = await deps.configs.latest(productId);
          const product = await deps.registry.get(productId);
          if (!product || !actorOnTeam(session?.principal ?? '', product.team ?? [])) throw new NotOnTeamError();
          now = { team: product.team ?? [], approval_rule: resolveConfig(latest?.overrides ?? {}).approval_rule };
        });
      };
  // Readiness list with Thanos and Tessa from the real checks (#108, #111).
  // Readiness of the fleet agents and Chuck Finley from the factory, on a portal pointed at a factory
  // (docs/guided-setup.md, "Readiness checks the fleet agents and Chuck Finley from the factory").
  const readinessUntil = (deadline: Deadline) => (factoryUrl ? new FactoryReadiness({ factoryUrl, sessions, known: knownFleet, reads: setupReads, deadline, ...factoryFetchOpt }) : null);
  const factoryReadiness = readinessUntil(setupDeadline);
  // "Check again" in the chat asks for answers that have not been shown yet.
  if (session && /\bno-cache\b/.test(String(req.headers['cache-control'] ?? ''))) setupReads.refresh(session.id + ' ');
  // The fleet's test product (docs/guided-setup.md, "The fleet's test product"): only a product marked fleetTest counts.
  const fleetTestProduct = async (): Promise<Product | null> => {
    const p = await deps.registry.get(FLEET_TEST_PRODUCT_ID);
    return p && p.fleetTest ? p : null;
  };
  // Thanos's credentials are checked with the cloud, which can take longer than the page waits. The check goes on, and
  // the next page takes its answer.
  const thanosReadiness = async (product: string | null, prefill: ReturnType<typeof cloudPrefill>, deadline: Deadline) =>
    thanosChecks.get(JSON.stringify([product, prefill]), () => fleetTestProductReadiness(stateDir, product, prefill, deps.thanosCredentialCheck), () => deadline.passed, deadline);
  const late = (item: ReadinessItem): ReadinessItem =>
    ({ ...item, state: 'not-checked', detail: 'Not checked yet: the check is taking longer than this page waits. Check again in a moment.' });
  // Which branch is a repo's default one, until Flo has said it (docs/agent-ci-jobs.md).
  const jobsBranch = (): string => settings.new_product.base_branch || 'main';
  // As part of adding a product and of a go. It never stops either: what is missing is shown in fleet setup.
  const allowJobsFor = async (signedIn: PortalSession, product: Product | null): Promise<boolean> => {
    if (!appSetupFactory || !product?.repos.length) return true;
    // The factory allowed them together with the product's team.
    if (product.factoryTeam?.told && !product.factoryTeam.problem) return true;
    return (await appSetupFactory.allowAgentJobs(signedIn, [product], jobsBranch()).catch(() => ['not known'])).length === 0;
  };
  // Products as product teams see them: the fleet's test product is left out (it still holds its repo claim).
  const teamProducts = async (): Promise<Product[]> => (await deps.registry.list()).filter((p) => !p.fleetTest);
  const productRepos = async (): Promise<string[]> => [...new Set((await deps.registry.list()).flatMap((p) => p.repos))];
  /** Adds repos to those Cody may work in on the factory, as this person. */
  const allowCody = async (by: PortalSession, repos: readonly string[], asAdmin = false): Promise<WorkspaceAnswer> => {
    const factory = factoryUrl ? new FactoryReadiness({ factoryUrl, sessions, known: knownFleet, ...factoryFetchOpt }) : null;
    const byTeam = await productTeams?.codyRepos() ?? [];
    const all = repos;
    repos = all.filter((r) => !byTeam.includes(r));
    if (all.length && !repos.length && !asAdmin) return { state: 'ready', missing: [], detail: `Cody may work in ${all.join(', ')} already` };
    if (!factory || !all.length) return { state: 'unknown', missing: [...repos], detail: factory ? 'no product has a repo yet' : 'this portal is not pointed at a factory' };
    const found = await factory.fleetAgents(by);
    if ('problem' in found) return { state: 'unknown', missing: [...repos], detail: found.problem.replace(/\.$/, '') };
    const cody = found.agents.find((x) => x.role === 'cody')!;
    return allowWorkspace((method, path, body) => factory.request(by, method, path, body), cody.id, repos);
  };
  /** Lets the portal wake Flo when work stands still, with this person's rights. Null when it can, else why not. */
  const setUpFlowHook = async (by: PortalSession, again = false): Promise<string | null> => {
    if (!flowHook || !appSetupFactory || (!again && flowHook.ready() && !flowHook.broken())) return null;
    try {
      const flow = await appSetupFactory.agentIdFor(by, 'flow');
      if ('problem' in flow) return flow.problem.replace(/\.$/, '');
      const why = await flowHook.setUp(flow.id, (method, path, body) => appSetupFactory.request(by, method, path, body));
      if (!why) lostWork?.tryAgain();
      return why;
    } catch { return 'the portal could not keep the secret in its data folder'; }
  };
  /** What adding a product needs in the agents' policies, as the person who added it: Cody's repos and the CI jobs. False when something is missing. */
  const allowAgents = async (by: PortalSession, product: Product): Promise<boolean> => {
    if (!appSetupFactory) return true;
    const team = await productTeams?.sync({ sessionId: by.id }, product.productId) ?? '';
    if (!product.repos.length) return !team;
    const [cody, jobs] = await Promise.all([allowCody(by, product.repos), allowJobsFor(by, await deps.registry.get(product.productId)), setUpFlowHook(by)]);
    return cody.state === 'ready' && jobs && !team;
  };
  /** What the one GitHub sign-in of product teams needs on the factory. Null where it cannot work: only the factory's own add-on may use it. */
  const signInSetup = async (by: PortalSession, org: string, factory: FactoryReadiness | null): Promise<SignInSetup | null> => {
    const addon = deps.addonName ?? process.env.ADDON_NAME?.trim();
    if (!addon || !githubRepoSetup || !factory || !org) return null;
    const fleet = await factory.fleetIds(by);
    return 'problem' in fleet ? null : { addon, agents: fleet.agents.map((a) => a.id), org, appsPage: publicBase + GITHUB_APPS_PAGE };
  };
  const signInReadiness = async (by: PortalSession | null, org: string, factory: FactoryReadiness | null): Promise<ReadinessItem | undefined> => {
    const setup = by && await signInSetup(by, org, factory);
    return setup ? signInItem((method, path, body) => factory!.request(by, method, path, body), setup) : undefined;
  };
  const flowHookItem = (flow: string, read: FactoryRead) =>
    (flowHook ?? new FlowHook({ factoryUrl: factoryUrl! })).item(flow, read, Boolean(flowHook), Boolean(serviceToken?.()));
  // Thanos and Tessa are checked against the fleet's test product, not the product teams' products.
  const readinessFor = async (st: typeof settings, session: PortalSession | null = null, deadline = setupDeadline): Promise<ReadinessItem[]> => {
    const items = fleetReadiness(st, deps.apps);
    const testProduct = await fleetTestProduct();
    const [real, signIn, fleet, teams] = await Promise.all([
      thanosReadiness(testProduct?.productId ?? null, cloudPrefill(st.cloud), deadline),
      signInReadiness(session, st.new_product.github_org, readinessUntil(deadline)),
      readinessUntil(deadline)?.itemsFor(session, configuredAppsText(deps.apps), st.new_product.github_org, await productRepos(), { products: await deps.registry.list(), branch: jobsBranch(), codyRepos: await productTeams?.codyRepos() ?? [] }, flowHookItem) ?? null,
      session?.factoryGrant && productTeams ? deadline.within(productTeams.item(session), undefined) : undefined,
    ]);
    return [...items, ...(signIn ? [signIn] : []), ...(fleet ? [fleet.jurors, ...(fleet.deployHook ? [fleet.deployHook] : []), ...(fleet.flowHook ? [fleet.flowHook] : []), ...(fleet.agentJobs ? [fleet.agentJobs] : []), ...(fleet.sideBySide ? [fleet.sideBySide] : []), ...(teams ? [teams] : []), ...(fleet.workspace ? [fleet.workspace] : []), runCostsItem(factoryCosts, Boolean(process.env.ADDON_NAME?.trim())), fleet.work, ...(fleet.chat ? [fleet.chat] : [])] : [])].map((i) => (i.id === 'thanos' ? real?.thanos ?? late(i) : i.id === 'tessa' ? real?.tessa ?? late(i)
      : fleet && i.id === 'agents' ? fleet.agents : fleet && i.id === 'finley' ? fleet.finley
      : fleet && i.id === 'github-apps' ? fleet.githubApps : fleet && i.id === 'github-org' ? fleet.githubOrg : i));
  };
      const defaults = async () => (await deps.newProductDefaults?.()) ?? defaultsFromAdmin(settings);
      /**
       * On a factory an existing repo is registered only once it is shown to be the team's
       * (docs/guided-setup.md, "A repo is registered only by someone who can write to it"). Until then the product has no
       * repo. A portal with no factory has nobody to ask, and its typed names prove nothing either.
       */
      const signInOffer = async (by: PortalSession, org = settings.new_product.github_org): Promise<SignInOffer> =>
        (githubRepoSetup && isFactoryFlowRunner(flowRunner) ? githubRepoSetup.offered(by, org) : 'unknown');
      const repoSetupOffered = async (by: PortalSession, org?: string): Promise<boolean> => await signInOffer(by, org) === 'ready';
      /** Where one GitHub sign-in shows that the repos a product still waits for are the team's. Empty when the factory does not offer it: then Flo looks for a one-time code. */
      const connectUrl = async (by: PortalSession, p: Product): Promise<string> =>
        (p.reposToProve?.length && await repoSetupOffered(by, p.reposToProve[0]!.split('/')[0]!) ? repoSetupPath(p.productId) : '');
      /** The open question about a product's repo, as it is answered: with the sign-in where that is enough. */
      const questionOf = (p: Product, connect: string): RepoQuestion | null => {
        const q = repoQuestion(p);
        if (q?.kind !== 'prove') return q;
        return { ...q, ...(connect ? { signIn: portalAddress(req) + connect } : {}), ...(sdlcFor(p) === q.repo ? { sdlc: sdlcConsent(q.repo) } : {}) };
      };
      const askForRepos = (registration: RegistrationInput): RegistrationInput =>
        (isFactoryFlowRunner(flowRunner) && registration.kind !== 'new' && registration.repos.length
          ? { ...registration, kind: 'existing', repos: [], reposToProve: registration.repos } : registration);
      // One path for every brand-new or existing product the portal saves, the fleet's test product included: the
      // saved guidelines check for a brand-new product, the team identity check, registration, then Flo's run.
      const saveProductAndStartFlow = async (
        signedIn: PortalSession,
        registration: RegistrationInput,
        maxRepos: number,
        /** Runs once the product is saved, before the factory is asked for anything: what came with it is kept here. */
        registered: (p: Product) => void = () => {},
      ): Promise<{ status: number; body: Record<string, unknown> }> => {
        const noName = productNameProblem(registration.name);
        if (noName) return { status: 400, body: { error: 'registration_invalid', errors: [noName] } };
        if (registration.kind === 'new' && registration.repos.length && isFactoryFlowRunner(flowRunner)) {
          return { status: 400, body: { error: 'registration_invalid', errors: ['a brand-new product has no repo yet: it is created with a GitHub sign-in. For a repo that is already there, register an existing product.'] } };
        }
        if (registration.kind === 'new' || registration.branchProtectionYes) {
          const refusal = repoCreationRefusal(settings, admin);
          if (refusal) return { status: 403, body: { error: 'repo_creation_not_allowed', errors: [refusal] } };
        }
        if (registration.kind === 'new') {
          const plan = newProductPlan(settings, { name: registration.name, scope_id: registration.productId });
          if (!plan.configured) return { status: 409, body: { error: 'new_product_not_configured', errors: [plan.message], missing: plan.missing } };
        }
        const teamErrors = await teamIdentityErrors({ pm: registration.pm, techLead: registration.techLead }, signedIn.principal);
        if (teamErrors.length) return { status: 400, body: { error: 'team_not_factory_identity', errors: teamErrors } };
        const product = await deps.registry.register(askForRepos(registration), maxRepos);
        registered(product);
        await productTeams?.sync({ sessionId: signedIn.id }, product.productId);
        // Flo has nothing to onboard before the repo is the team's. She is woken when there is a code to check.
        if (product.reposToProve?.length) {
          const connect = await connectUrl(signedIn, product);
          return { status: 201, body: { product, flowRun: null, repoQuestion: questionOf(product, connect), ...(connect ? { connectUrl: connect } : {}), ...(appSetupFactory ? { githubStepUrl: repoSetupPath(product.productId) } : {}) } };
        }
        // The person creates the repo with their own GitHub authorization, where the factory can do that. Flo starts after it.
        // Where the factory says that the sign-in is not set up, Flo is not woken either: she cannot create the repo, and the page says what is missing.
        if (product.kind === 'new' && await signInOffer(signedIn) !== 'unknown') {
          return { status: 201, body: { product, flowRun: null, repoQuestion: null, githubStepUrl: repoSetupPath(product.productId) } };
        }
        const flowRun = await productLock.run(product.productId, async () => flowRunner.start({
          product, ...(sdlcWanted(product) ? { askSdlc: true as const } : {}),
          authorization: { principal: signedIn.principal, sessionId: signedIn.id },
          defaults: await defaults(),
        }));
        const saved = await deps.registry.get(product.productId) ?? product;
        await allowAgents(signedIn, saved);
        return { status: 201, body: { product: saved, flowRun, repoQuestion: questionOf(saved, '') } };
      };
      const isView = req.method === 'GET';
      /** What a page waits for the factory to say about runs. After that it shows what is stored; the read goes on. */
      const pageDeadline = new Deadline(deps.pageWaitMs ?? PAGE_WAIT_MS);
      const onPage = <T>(work: Promise<T>, stored: T): Promise<T> => (isView ? pageDeadline.within(work, stored) : work);
      // A product's Flo run as it stands now, refreshed from the harness while it is still going.
      const withFreshFlowRun = async (saved: Product, signedIn: PortalSession): Promise<Product> => {
        const now = await freshFlowRun(saved, signedIn);
        // The product is added: with the rights of the person who added it, never of someone else who looks at it. Once.
        const key = [signedIn.principal, now.productId, ...now.repos, now.agentJobs?.branch].join(' ');
        if (now.flowRun?.state === 'succeeded' && now.flowRun.startedBy === signedIn.principal && now.repos.length && !(Date.now() < (jobsTried.get(key) ?? 0))) {
          // Asked again after ten minutes when it did not work, for example because the factory did not answer.
          jobsTried.set(key, Date.now() + 10 * 60_000);
          if (await allowAgents(signedIn, now)) jobsTried.set(key, Infinity);
        }
        return now;
      };
      /** Why Flo is not told to go on a map now, or ''. Only one that has a setup to wait for is asked about. */
      const setupOpen = async (p: Product, signedIn: PortalSession): Promise<string> => (p.kind === 'new' || sdlcWanted(p) ? notSetUp(await onPage(withFreshFlowRun(p, signedIn), p)) : '');
      const freshFlowRun = async (saved: Product, signedIn: PortalSession): Promise<Product> => {
        // #203: a brand-new product's run shown as succeeded is checked against what onboarding promised.
        const unconfirmed = needsOnboardingCheck(saved);
        if (flowRunner.refreshRun && saved.flowRun && (isUnfinished(saved.flowRun.state) || saved.flowRun.state === 'unknown' || saved.flowRun.state === 'lost' || unconfirmed)) {
          const fresh = await flowRunner.refreshRun(saved.flowRun, { principal: signedIn.principal, sessionId: signedIn.id }, saved);
          if (fresh !== saved.flowRun) {
            // Someone else stored something newer meanwhile, such as another start: leave theirs.
            const now = await deps.registry.get(saved.productId);
            if (now && !isDeepStrictEqual(now.flowRun, saved.flowRun)) return now;
            // An onboarding run may have recorded the repo, board and commit while it was checked: keep those.
            return isView && !viewStores(saved.flowRun, fresh)
              ? deps.registry.noteFlowRun(saved.productId, fresh) : deps.registry.recordFlowRun(saved.productId, fresh);
          }
        }
        return saved;
      };

      const isToCreate = (p: Product) => p.kind === 'new' && !p.repos.length;
      /** The repos this step is about as things stand, or why there is none for this person. */
      const planFor = async (p: Product): Promise<{ all: string[]; repos: string[]; taken: string[]; create?: Omit<RepoToCreate, 'topics'> } | { status: number; problem: string }> => {
        const plan = isToCreate(p) ? onboardingInput(p, await defaults()) : null;
        if (plan && !plan.ready) return { status: 409, problem: 'Fleet configuration is not complete, so no repo can be created yet. A fleet admin completes it.' };
        const all = plan?.ready ? [plan.repo] : [...(p.mainRepo ? [p.mainRepo] : []), ...p.repos, ...(p.reposToProve ?? []).filter((r) => !sameRepo(r, p.mainRepo))];
        if (!all.length) return { status: 409, problem: 'This product has no repo yet.' };
        // `admin` is false for a product's own member on a call (asksAdmin), so a fleet admin on the team is asked about here.
        const refusal = plan ? repoCreationRefusal(settings, admin || await isAdmin(req)) : '';
        if (refusal) return { status: 403, problem: refusal };
        const taken: string[] = [];
        for (const repo of all) {
          const holder = await deps.registry.productForRepo(repo);
          if (holder && holder.productId !== p.productId) taken.push(repo);
        }
        const repos = all.filter((r) => !taken.includes(r));
        if (!repos.length) return { status: 409, problem: taken.map(repoClaimedText).join(' ') };
        return { all, repos, taken, ...(plan?.ready ? { create: { visibility: plan.visibility, description: plan.description, template: plan.template, ruleset: REPO_RULESET, files: repoFiles(plan) } } : {}) };
      };
      /** A repo is connected that Flo does not know, and the main repo is there. */
      const floIsDue = (p: Product) => Boolean(p.floToTell?.length) && !mainRepoWaited(p);
      /**
       * The portal's own read identity, for a member of the product whom the factory shows no GitHub App. It is used only to
       * ask whether an app is on one of this product's repos. A factory that does not let it read that answers 403.
       */
      const ownInspector = (by: PortalSession, p: Product): InstallationInspector | undefined => {
        const token = serviceToken?.();
        return token && factoryGitHubApps && isProductMember(p, by.principal)
          ? factoryGitHubApps.inspectorFor({ id: '', principal: '', factoryGrant: { accessToken: token, clientId: '', tokenEndpoint: '', resource: '' } } as PortalSession, setupDeadline)
          : undefined;
      };
      /** What the factory tells this person about the apps on one of the product's repos. Empty when it does not. */
      const appsNow = (by: PortalSession, repo: string): Promise<AppsNow> => {
        const late = (): AppsNow => ({ on: {}, links: {} });
        return githubRepoSetup ? onPage(githubRepoSetup.appsOn(by, repo), late()) : Promise.resolve(late());
      };
      /**
       * How a product's repos stand on GitHub for this person, and what can be done now. The product's GitHub page, its JSON
       * and the list of what is left are all made from it.
       */
      const repoStep = async (signedIn: PortalSession, saved: Product) => {
        const productId = saved.productId;
        const going = isGoing(saved);
        const plan = await planFor(saved);
        if (!('repos' in plan)) return plan;
        const { create } = plan;
        const last = githubRepoSetup?.outcome(signedIn, productId);
        const outcome = last?.repos.some((r) => plan.repos.some((x) => sameRepo(x, r))) ? last : undefined;
        const working = githubRepoSetup?.holds(productId);
        const createdBy = (repo: string) => saved.repoSetups?.findLast((x) => x.createdNow && sameRepo(x.repo, repo));
        // Read in this request, after whatever the authorization did, with this page's own time limit.
        const readRepos = async (): Promise<RepoOnPage[]> => {
          const inspector = inspectorFor(req, setupDeadline);
          const own = ownInspector(signedIn, saved);
          const links = (await knownFleet.get().catch(() => null))?.links ?? {};
          return Promise.all([...(create && !createdBy(plan.repos[0]!) && outcome?.finish.kind !== 'done' ? plan.taken : plan.all)].map(async (repo) => {
            const by = createdBy(repo)?.githubLogin;
            return { repo, registered: saved.repos.some((r) => sameRepo(r, repo)), ...(by ? { createdBy: by } : {}), ...(plan.taken.includes(repo) ? { problem: repoClaimedText(repo), agents: [] } : { agents: await appsOnRepo(inspector, repo, { links: links[repo.split('/')[0]!.toLowerCase()], results: saved.repoSetups?.findLast((x) => x.apps.length && sameRepo(x.repo, repo))?.apps, now: await appsNow(signedIn, repo) }, undefined, own) }) };
          }));
        };
        const maxRepos = resolveConfig((await deps.configs.latest(productId))?.overrides ?? {}).repos.max_per_product;
        const count = saved.repos.length + (saved.reposToProve?.length ?? 0);
        /** Why no sign-in makes the repo as it is to be made, or ''. */
        const cannotMake = create?.template && create.visibility === 'internal'
          ? 'GitHub cannot make an internal repo from a template with the sign-in. A fleet admin sets the visibility of new repos to private or public, or takes the template repo out, in fleet setup.' : '';
        const offerFor = (repo: string): Promise<SignInOffer> => onPage(signInOffer(signedIn, repo.split('/')[0]!), 'unknown');
        const offeredFor = async (repo: string): Promise<boolean> => !cannotMake && await offerFor(repo) === 'ready';
        const waited = saved.repos.length ? mainRepoWaited(saved) : undefined;
        const floCanStart = !create && !going && floIsDue(saved) && !outcome?.goOn;
        const view = async (): Promise<Omit<RepoSetupState, 'product'>> => {
          const repos = await readRepos();
          const next = create ? plan.repos : connectable(repos, true).signIn?.repos ?? plan.repos;
          const offer = await offerFor(next[0]!);
          const offered = !cannotMake && offer === 'ready';
          // Said where the sign-in is what is needed. A factory that does not say is only mentioned where nothing else creates the repo.
          const noSignIn = cannotMake || (offer === 'ready' || (offer === 'unknown' && !create) || (!create && !connectable(repos, true).signIn) ? '' : noSignInText(offer, next[0]!.split('/')[0]!));
          const look = saved.branchLook;
          const setUp: NonNullable<RepoSetupState['setUp']> = {
            ...(saved.sdlcCommit ? { sdlcCommit: saved.sdlcCommit } : {}),
            ...(look || saved.branchProtected !== undefined ? { protected: look ? look.protected : saved.branchProtected! } : {}),
            ...(saved.agentJobs ? { jobs: { state: saved.agentJobs.state, ...(saved.agentJobs.url ? { url: saved.agentJobs.url } : {}) } } : {}),
          };
          return {
            repos, floWorking: going, ...(floCanStart ? { floCanStart } : {}), ...(waited ? { floWaitsFor: waited } : {}), mayAddRepo: !create && offered && count < maxRepos,
            ...(create ? { create: { repo: plan.repos[0]!, visibility: create.visibility }, ...(offered ? { signIn: { repos: plan.repos } } : {}) } : connectable(repos, offered)),
            ...(noSignIn ? { noSignIn } : {}),
            ...(working ? { working } : {}), ...(Object.keys(setUp).length ? { setUp } : {}), ...(outcome ? { result: outcome } : {}),
          };
        };
        return { going, plan, create, readRepos, maxRepos, offeredFor, offerFor, cannotMake, floCanStart, view };
      };
      /** What is left of fleet setup, as this fleet admin can see it (setup/steps.ts). */
      const stepsOfFleet = async (signedIn: PortalSession, readiness: ReadinessItem[]): Promise<Step[]> => {
        const base = portalAddress(req);
        const org = GITHUB_ORG_RE.test(settings.new_product.github_org) ? settings.new_product.github_org : '';
        const found = await fleetTestProduct();
        const test = found && await onPage(withFreshFlowRun(found, signedIn), found);
        const setup = test && setupOf(test, atWork(test));
        const [agents, apps, approval, environment, toApprove] = await Promise.all([
          factoryReadiness ? factoryReadiness.fleetAgents(signedIn) : null,
          factoryReadiness && org ? factoryReadiness.fleetAppRows(signedIn, org) : null,
          productTeams && signedIn.factoryGrant ? setupDeadline.within(productTeams.view(signedIn), null) : null,
          test ? productEnvironmentView(stateDir, test.productId) : null,
          fleetApprovals && signedIn.factoryGrant ? setupReads.get<FleetApprovalsView>(`${signedIn.id} what is to approve`, () => fleetApprovals.view(signedIn), (v) => !('problem' in v), setupDeadline)
            .then((v) => v ?? { problem: 'The factory took too long to say what is to approve. Ask again in a moment.' }) : null,
        ]);
        const noModels = readiness.find((i) => i.id === 'agents')?.needs?.includes('model') && fleetModels
          ? await setupDeadline.within(fleetModels.noChoice(signedIn), undefined) : undefined;
        const toCreate = test && isToCreate(test) && !test.flowRun && await repoSetupOffered(signedIn);
        const off = environment?.environment && environment.environment.cloud !== 'local' ? await switchProblem(stateDir, test!.productId) : undefined;
        const draft = readiness.find((i) => i.id === 'draft')?.state === 'missing' ? [{ key: 'draft.drafting_table', label: 'Drafting table, a repo as owner/name' }, { key: 'draft.answer', label: 'already-adopted or want-to-adopt' }] : [];
        return fleetSteps({
          base, org, readiness, approval, prefill: cloudPrefill(settings.cloud), settings: settings as unknown as Record<string, unknown>,
          ...(agents ? {} : { noFactory: 'This portal is not pointed at a factory, so there is no fleet to set up here.' }),
          agents: agents && 'problem' in agents ? agents : 'there', toApprove, apps, canCreateApps: Boolean(githubAppSetup),
          missing: [...missingFleetSettings(settings), ...draft],
          ...(noModels ? { noModels } : {}),
          ...(agents && 'agents' in agents ? { thanosChat: `${new URL(factoryUrl).origin}/?view=workbench&agent=${encodeURIComponent(agents.agents.find((a) => a.role === 'thanos')!.id)}` } : {}),
          testProduct: test ? { environment: environment!.environment ?? null, ...(toCreate ? { create: base + repoSetupPath(test.productId) } : {}), ...(environment!.needs ? { needs: { text: environment!.needs, fields: environment!.missing! } } : {}), ...(off ? { off } : {}), ...(setup ? { setup } : {}), ...(setup && repoQuestion(test!) ? { question: repoQuestion(test!)! } : {}) } : null,
        });
      };
      /** What is left before a product's work goes on by itself. */
      const stepsOfProduct = async (signedIn: PortalSession, saved: Product): Promise<Step[]> => {
        const step = appSetupFactory ? await repoStep(signedIn, saved) : { problem: 'This portal is not pointed at a factory, so it does not know the fleet\'s GitHub Apps.' };
        const github = 'problem' in step ? { repos: [], mayAddRepo: false, floWorking: isGoing(saved), problem: step.problem } : await step.view();
        const run = archieRuns.latestForProduct(saved.productId);
        const epics = listProductMaps(saved.productId, drafts).filter((m) => m.map.kind === 'epic-map');
        // What Archie has answered or changed since, before it is said what to do with each map.
        await onPage(Promise.all(epics.filter((m) => !locks.isLocked(saved.productId, m.mapId)).map((m) => refreshMapArchieRevisions(saved.productId, m.mapId, signedIn, true))).then(() => {}), undefined);
        const maps = await Promise.all(epics.map(async ({ mapId, data }) => {
          const lock = locks.get(saved.productId, mapId), now = shownRevision(saved.productId, mapId, data), strange = strangeRepo(saved, now.data), archie = lock ? '' : archieAt(saved.productId, mapId);
          return { mapId, title: mapTitle(now.data), revision: now.revision, approved: Boolean(lock), go: Boolean(lock && wasTold(lock)), ...(strange ? { strangeRepo: strange } : {}), ...(archie ? { archie } : {}) };
        }));
        const setup = setupOf(saved, atWork(saved));
        // Under the name it has now: after a rename the repo of before is not this one.
        const made = 'create' in step && step.create && saved.repoSetups?.some((x) => x.createdNow && sameRepo(x.repo, step.plan.repos[0]!));
        const mayNotStart = setup?.state === 'failed' && !makesNoRepo(saved) ? repoCreationRefusal(settings, admin || await isAdmin(req)) : '';
        const cloud = await productCloud(stateDir, saved.productId, (await fleetTestProduct())?.productId, await thanosSwitches.answerFor(saved.productId));
        return productSteps({
          ...(cloud ? { cloud } : {}), ...(waitingPrds.get(saved.productId) ? { kept: waitingPrds.get(saved.productId)! } : {}), base: portalAddress(req), product: saved, github, question: repoQuestion(saved), maps, ...(setup ? { setup } : {}), ...(setup?.pull ? { sdlcLook: sdlcLook(saved) } : {}), ...(sdlcFor(saved) ? { sdlcFor: sdlcFor(saved)! } : {}), ...(made ? { repoMade: true as const } : {}), ...(saved.flowRun && isHeldUp(saved.flowRun) ? { held: heldUpText(saved.flowRun, 'Flo') } : {}), ...(mayNotStart ? { mayNotStart } : {}),
          ...(isProductMember(saved, signedIn.principal) ? {} : { outside: saved.team.map((m) => m.id) }),
          idea: !run ? { state: 'none' } : run.state === 'succeeded' ? { state: 'drawn' } : isUnfinished(run.state) || (run.state === 'unknown' && !neverConfirmed(run)) ? { state: 'working', detail: againText(run).trim() } : { state: 'failed', detail: run.failure || run.progress },
        });
      };

      if (req.method === 'GET' && url.pathname === '/') {
        // On a portal pointed at a factory, the old registration form gives way to guided setup
        // (docs/guided-setup.md, "The old registration form at `/` gives way to guided setup").
        if (factoryUrl) {
          if (!session) return html(res, 401, signInPage('/ui/setup'));
          return redirect(res, '/ui/setup');
        }
        const adm = await adminStore.get();
        return html(res, 200, withPortalChrome(registrationForm(await fleetFor(), factoryUrl ? (session?.principal ?? '') : undefined), adm.company_name, admin));
      }
      if (req.method === 'GET' && url.pathname === '/api/fleet') {
        // The fleet's modules and agent names are for signed-in people only.
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const f = await fleetFor();
        return send(res, 200, { modules: f.moduleNames, costEnabled: f.costEnabled, agents: fleetAgents(f) });
      }
      if (url.pathname === OPENAPI_PATH) return send(res, 200, openApi(portalAddress(req)));
      if (url.pathname === MCP_PATH) {
        if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed', errors: ['Send each MCP message with POST.'] }, { allow: 'POST' });
        // Only with an AI's own token: a tool's call is recorded as that AI's.
        if (!ai || !aiToken) return send(res, 403, { error: 'ai_sign_in_needed', errors: ['These tools are for an AI that signed in for a person. Start with POST /api/ai/sign-in.'] });
        const answer = await answerMcp(req, aiToken, basePath, await jsonBody(req) as Record<string, unknown>);
        if (answer.body) return send(res, answer.status, answer.body);
        res.writeHead(answer.status);
        return res.end();
      }
      // What is left, for the person and for their AI (docs/whats-left.md). The portal's pages show the same steps.
      // Asked again after each step, so what was read before the step does not answer it.
      if (url.pathname === '/api/setup/status' && session) setupReads.refresh(session.id + ' ');
      if (url.pathname === '/api/setup/status' && session) return send(res, 200, { steps: await stepsOfFleet(session, await readinessFor(settings, session)) });
      if (parts[0] === 'api' && parts[1] === 'products' && parts[3] === 'enablement' && parts.length === 4 && session && ruleProduct) {
        await onPage(refreshProductArchieRuns(ruleProduct.productId, session, ruleProduct.name), undefined);
        return send(res, 200, { steps: await stepsOfProduct(session, await onPage(withFreshFlowRun(ruleProduct, session), ruleProduct)) });
      }
      if (parts[0] === 'api' && parts[1] === 'small-work') {
        const maySee = async (r: SmallWorkRequest): Promise<boolean> =>
          mayUse(await deps.registry.get(r.productId)) || Boolean(session && r.submittedBy === session.principal);
        if (req.method === 'POST' && parts.length === 2) {
          const recorded = await submitSmallWork(
            {
              registry: productLookup, store: smallWork, fallbackProductId,
              ...(session ? { submittedBy: session.principal } : {}),
              // A repo no product claims goes to the fallback product, whoever asks.
              mayUse: async (productId, source) => source === 'fallback' || mayUse(await deps.registry.get(productId)),
            },
            (await body(req)) as never,
          );
          return send(res, 201, recorded);
        }
        if (req.method === 'GET' && parts.length === 2) {
          const backlogOnly = url.searchParams.get('backlog') === '1' || url.searchParams.get('backlog') === 'true';
          const all = backlogOnly ? await smallWork.listBacklog() : await smallWork.list();
          if (agent || admin) return send(res, 200, all);
          const mine = new Set((await deps.registry.list()).filter(mayUse).map((p) => p.productId));
          return send(res, 200, all.filter((r) => mine.has(r.productId) || r.submittedBy === session?.principal));
        }
        if (req.method === 'GET' && parts.length === 3) {
          const recorded = await smallWork.get(parts[2] ?? '');
          if (!recorded || !(await maySee(recorded))) return send(res, 404, { error: 'request_not_found' });
          return send(res, 200, recorded);
        }
        // Sizing and starting work belong to the product's people and the fleet's agents, not to whoever asked for it.
        if (req.method === 'POST' && parts.length === 4 && !agent && !admin) {
          const recorded = await smallWork.get(parts[2] ?? '');
          if (!recorded || !mayUse(await deps.registry.get(recorded.productId))) return send(res, 404, { error: 'request_not_found' });
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'size-check') {
          const recorded = await recordSizeCheck(smallWork, parts[2] ?? '', (await body(req)) as SizeAssessment);
          return send(res, 200, recorded);
        }
        if (req.method === 'POST' && parts.length === 4 && parts[3] === 'start') {
          const recorded = await startSmallWork(
            { store: smallWork, modules: startCheckModules, productState: { isDeployFrozen: (p) => productStartState.isDeployFrozen(p), hold: async (p) => smallWorkHold(resolveConfig((await deps.configs.latest(p))?.overrides ?? {}), runCosts.listByProduct(p), stories.currentPhase(p)) } },
            parts[2] ?? '',
          );
          return send(res, 200, recorded);
        }
        return send(res, 404, { error: 'not_found' });
      }
      if (parts[0] === 'api' && parts[1] === 'start-state' && parts.length === 3) {
        const productId = parts[2] ?? '';
        if (!productId) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET') return send(res, 200, productStartState.get(productId));
        if (req.method === 'PUT') {
          const payload = (await body(req)) as { deployFreeze?: unknown };
          if (typeof payload.deployFreeze !== 'boolean') {
            return send(res, 400, { error: 'start_state_invalid', errors: ['deployFreeze must be a boolean'] });
          }
          return send(res, 200, productStartState.setDeployFreeze(productId, payload.deployFreeze));
        }
        return send(res, 404, { error: 'not_found' });
      }
      if (parts[0] === 'api' && parts[1] === 'repos' && req.method === 'GET' && parts.length === 4) {
        const repo = `${decodePathSegment(parts[2] ?? '')}/${decodePathSegment(parts[3] ?? '')}`;
        const owner = await deps.registry.productForRepo(repo);
        if (!owner) return send(res, 404, { error: 'repo_not_registered' });
        const product = await deps.registry.get(owner.productId);
        if (!mayUse(product)) return send(res, 404, { error: 'repo_not_registered' });
        const latest = await deps.configs.latest(owner.productId);
        return send(res, 200, {
          repo,
          productId: owner.productId,
          product,
          version: latest?.version ?? 0,
          resolved: resolveConfig(latest?.overrides ?? {}),
        });
      }
      if (url.pathname === '/api/ai/sign-in') {
        const asked = aiAccess.start((await jsonBody(req) as { name?: unknown }).name, clientAddress(req, proxies));
        if (!asked) return send(res, 429, { error: 'too_many_requests', errors: ['Too many sign-ins were started from your network address just now. Try again in a minute.'], retryAfterSeconds: 60 }, { 'retry-after': '60', 'cache-control': 'no-store' });
        // The link has no code in it: the person types the one their own AI shows them, so a link that somebody sent does nothing.
        return send(res, 200, {
          device_code: asked.deviceCode, user_code: asked.userCode, verification_uri: portalAddress(req) + AI_PAGE_PATH, expires_in: asked.expiresIn, interval: asked.interval,
        }, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/api/ai/token') {
        const got = aiAccess.collect((await jsonBody(req) as { device_code?: unknown }).device_code);
        if ('error' in got) return send(res, 400, { error: got.error, errors: [AI_TOKEN_ANSWERS[got.error]] }, { 'cache-control': 'no-store' });
        return send(res, 200, { access_token: got.token, token_type: 'Bearer', expires_in: Math.floor((got.access.endsAt - Date.now()) / 1000), ...aiView(got.access) }, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/api/ai/access' && session) return send(res, 200, { person: session.principal, ...(ai ? { you: aiView(ai) } : {}), acting: aiAccess.list(session.principal).map(aiView) });
      if (url.pathname === '/api/ai/approvals' && session) return send(res, 200, { approvals: aiRecords.list((e) => e.person === session.principal) });
      if (url.pathname === '/api/ai/end' && session) {
        // An AI ends only itself; the person ends one, or all of them.
        const { id } = await jsonBody(req) as { id?: unknown };
        const done = aiAccess.end(session.principal, ai ? ai.id : typeof id === 'string' ? id : undefined);
        return send(res, 200, { ended: done.ended, ...(done.notDeleted ? { notDeleted: done.notDeleted, message: NOT_DELETED } : {}) });
      }
      if ((url.pathname === AI_PAGE_PATH || url.pathname.startsWith(`${AI_PAGE_PATH}/`)) && session) {
        const person = { company: settings.company_name, principal: session.principal, isAdmin: admin };
        const sessionEndsAt = sessions.endsAt?.(session.id) ?? Date.now() + AI_ACCESS_MS;
        const yours = (status: number, ok?: boolean, text = '') => html(res, status, yourAiPage({ ...person, list: aiAccess.list(session.principal), approvals: aiRecords.list((e) => e.person === session.principal).slice(0, 20), ...(text ? { said: { ok: ok!, text } } : {}) }));
        const notThere = (why: 'unknown' | 'decided' | 'too-many') => (why === 'decided' ? yours(200, true, 'You have decided about this code already. Below is who acts for you now.') : why === 'too-many'
          ? yours(429, false, 'Too many wrong codes. Wait ten minutes, then ask your AI for a new one.')
          : yours(404, false, 'This code does not work. It was used already, it ran out after ten minutes, somebody else opened it first, or it was mistyped. Ask your AI for a new one.'));
        if (req.method === 'GET') return yours(200);
        const form = new URLSearchParams(await rawBody(req));
        if (url.pathname === AI_PAGE_PATH) {
          const code = cleanCode(form.get('code'));
          if (!code) return yours(400, false, 'A code has eight letters or digits, such as ABCD-2345.');
          const asked = aiAccess.look(code, { id: session.id, principal: session.principal });
          return typeof asked === 'string' ? notThere(asked) : html(res, 200, askPage({ ...person, asked, endsAt: Math.min(Date.now() + AI_ACCESS_MS, sessionEndsAt) }));
        }
        if (url.pathname === `${AI_PAGE_PATH}/end`) {
          if (aiAccess.end(session.principal, form.get('id') || undefined).notDeleted) return yours(500, false, NOT_DELETED);
          return redirect(res, safeReturnTo(form.get('back')));
        }
        const decision = form.get('decision');
        if (decision !== 'approve' && decision !== 'refuse') return yours(400, false, 'Press Approve or Refuse.');
        const done = aiAccess.decide({ code: cleanCode(form.get('code')), proof: form.get('proof') ?? '', approve: decision === 'approve', by: { id: session.id, principal: session.principal }, sessionEndsAt });
        if (done === 'unknown' || done === 'decided' || done === 'too-many') return notThere(done);
        return done === 'refused' ? yours(200, true, 'Refused. The AI got nothing.') : yours(200, true, `Approved. Go back to your AI: “${done.name}” acts for you now.`);
      }
      if (url.pathname === FLEET_APPROVALS_PAGE && session) {
        const page = { company: settings.company_name, principal: session.principal };
        if (!admin && adminNotKnown()) return;
        if (!admin) return html(res, 403, fleetApprovalsPage({ ...page, view: { problem: 'Only a fleet admin can see this.' } }));
        if (!fleetApprovals) return html(res, 409, fleetApprovalsPage({ ...page, view: { problem: 'This portal is not pointed at a factory, so there is nothing to approve.' } }));
        if (req.method === 'GET') return html(res, 200, fleetApprovalsPage({ ...page, view: await fleetApprovals.view(session, true) }));
        const done = await fleetApprovals.approve(session, new URLSearchParams(await rawBody(req)).get('list'), { how: 'pressed' });
        const view = done.body.list ? { list: done.body.list } : await fleetApprovals.view(session, true);
        return html(res, done.status, fleetApprovalsPage({ ...page, view, said: { ok: done.status === 200, text: done.body.message, ...(done.body.results && done.status !== 200 ? { results: done.body.results } : {}) } }));
      }
      if (req.method === 'GET' && url.pathname === '/auth/login') {
        const error = url.searchParams.get('error') === 'signin_failed'
          ? 'Sign-in did not complete. Try again.' : undefined;
        return html(res, 200, signInPage(url.searchParams.get('returnTo') ?? '/ui/setup', error));
      }
      if (req.method === 'GET' && url.pathname === '/auth/factory/start') {
        if (!factorySignIn) return send(res, 404, { error: 'not_found' });
        try {
          const started = await factorySignIn.start(safeReturnTo(url.searchParams.get('returnTo')));
          res.writeHead(302, { location: started.location, 'cache-control': 'no-store', 'set-cookie': factorySignIn.loginCookie(started.browser) });
          return res.end();
        } catch {
          return html(res, 503, signInPage('/ui/setup', 'The Agent Factory sign-in could not be reached. Try again later.'));
        }
      }
      if (req.method === 'GET' && url.pathname === '/auth/callback') {
        if (!factorySignIn) return send(res, 404, { error: 'not_found' });
        const done = await factorySignIn.finish(url.searchParams, cookieValue(req, LOGIN_COOKIE));
        if (!done) {
          return redirect(res, '/auth/login?error=signin_failed', { 'set-cookie': factorySignIn.clearLoginCookie(), 'cache-control': 'no-store' });
        }
        const created = sessions.create(done.actor, done.grant);
        await knownPeople.add(done.actor);
        return redirect(res, safeReturnTo(done.returnTo), {
          'set-cookie': [sessionCookie(created.id, factorySignIn.secureCookies), factorySignIn.clearLoginCookie()],
          'cache-control': 'no-store',
        });
      }
      if (req.method === 'POST' && url.pathname === '/auth/login') {
        // #104: a typed name never creates a session unless the development stub is on.
        if (!devTypedLogin) return send(res, 404, { error: 'not_found' });
        const raw = await rawBody(req);
        const ctype = String(req.headers['content-type'] ?? '');
        let principal = '';
        let returnTo = '/ui/setup';
        if (ctype.includes('application/json')) {
          // Review of #152: a body that is not valid JSON gets 400 invalid_json, not a server error.
          const parsed = raw ? parseJsonBody(raw) as { principal?: string; returnTo?: string } : {};
          principal = String(parsed.principal ?? '').trim();
          returnTo = safeReturnTo(parsed.returnTo ?? null);
        } else {
          const form = new URLSearchParams(raw);
          principal = String(form.get('principal') ?? '').trim();
          returnTo = safeReturnTo(form.get('returnTo'));
        }
        assertNoSecrets({ principal });
        if (!HANDLE_RE.test(principal)) return send(res, 400, { error: 'validation_failed', message: 'principal is required' });
        const created = sessions.create(principal);
        await knownPeople.add(principal);
        return redirect(res, returnTo, { 'set-cookie': sessionCookie(created.id, publicOrigin.startsWith('https:')) });
      }
      if (req.method === 'POST' && url.pathname === '/auth/logout') {
        if (session) {
          // Every AI of this person, also one they let in from another browser.
          const left = aiAccess.end(session.principal).notDeleted;
          const deleted = sessions.delete(session.id) !== false;
          await endSession(session);
          if (left || !deleted) return sendHtml(res, 500, signInPage('/', `You are signed out. ${NOT_DELETED}`), { 'set-cookie': clearSessionCookie() });
        }
        return redirect(res, '/auth/login', { 'set-cookie': clearSessionCookie() });
      }
      if (req.method === 'GET' && url.pathname === '/ui/flow-client.js') {
        const known = { etag: flowClientTag, 'cache-control': 'no-cache', vary: 'accept-encoding' };
        if (req.headers['if-none-match'] === flowClientTag) { res.writeHead(304, known); return res.end(); }
        const type = { 'content-type': 'text/javascript; charset=utf-8', ...known };
        if (!acceptsGzip(req)) { res.writeHead(200, type); return res.end(FLOW_CLIENT); }
        res.writeHead(200, { ...type, 'content-encoding': 'gzip' });
        return res.end(flowClientGzip);
      }
      if (req.method === 'GET' && PAGE_SCRIPTS.has(url.pathname)) {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(rewriteDocument(PAGE_SCRIPTS.get(url.pathname)!, basePath));
      }
      if (req.method === 'GET' && url.pathname === '/ui/flow-mascot.webp') {
        res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'no-cache' });
        return res.end(FLOW_MASCOT);
      }
      if (req.method === 'GET' && (url.pathname === '/ui/setup' || url.pathname === '/ui/register' || url.pathname === PRODUCT_SETUP_PATH)) {
        // After sign-in the person comes back to the same address, query included (safeReturnTo checks it).
        if (!session) return html(res, 401, signInPage(url.pathname + url.search));
        // The old product registration address leads to product onboarding, keeping the query.
        if (url.pathname === '/ui/register') return redirect(res, PRODUCT_SETUP_PATH + url.search);
        // Fleet setup is for the fleet admin. Anyone else, and a link that names a product (?name=), goes to product
        // onboarding, keeping the query (docs/guided-setup.md, "Fleet setup and product onboarding are separate screens").
        if (url.pathname === '/ui/setup' && (!admin || url.searchParams.has('name'))) {
          const keep = new URLSearchParams(url.search);
          keep.delete('fleet');
          const q = keep.toString();
          return redirect(res, PRODUCT_SETUP_PATH + (q ? '?' + q : ''));
        }
        const setupMode = url.pathname === PRODUCT_SETUP_PATH ? 'product' : 'fleet';
        // Admin settings (#64): name a missing new-product setting on product onboarding.
        const setupName = setupMode === 'product' ? (url.searchParams.get('name') ?? '') : '';
        const setupAdm = await adminStore.get();
        const setupPlan = setupName ? newProductPlan(setupAdm, { name: setupName, scope_id: url.searchParams.get('scope_id') ?? undefined }) : null;
        // A product is made on one page with one form. The chat stays for what else is asked about a product's repo or cloud.
        if (setupMode === 'product' && !url.searchParams.has('repo') && !url.searchParams.has('thanos')) {
          const esc = (v: string) => v.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
          const missing = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
          const noNewRepo = repoCreationRefusal(settings, admin) || (missing.configured ? '' : 'Fleet setup is not finished, so no new repo can be made yet.');
          const asked = setupPlan && !setupPlan.configured ? setupPlan : null;
          return html(res, 200, newProductPage({
            company: settings.company_name,
            principal: session!.principal,
            isAdmin: admin,
            org: settings.new_product.github_org,
            noNewRepo,
            name: setupName,
            scopeId: url.searchParams.get('scope_id') ?? '',
            ...(asked ? { notice: `<div class="alert" role="alert"><p>${esc(asked.message)}</p><ul>${asked.missing.map((m) => `<li>${esc(m.label)}</li>`).join('')}</ul>${admin ? '<p><a href="/ui/setup?fleet=1">Set up fleet configuration in the guided chat</a></p>' : ''}</div>` } : {}),
          }));
        }
        let setupPageHtml = renderSetup(settings.company_name, session!.principal, setupMode, admin);
        return html(res, 200, setupPageHtml);
      }
      // Guided setup step d8: create or install one fleet agent's GitHub App (fleet admin only). The portal asks the
      // factory to start the setup as the signed-in fleet admin, then sends the factory's manifest on to GitHub.
      if ([GITHUB_APP_START_PATH, GITHUB_APP_CALLBACK_PATH, REGISTRATION_APP_START_PATH, REGISTRATION_APP_CALLBACK_PATH].includes(url.pathname)) {
        const forRegistration = url.pathname === REGISTRATION_APP_START_PATH || url.pathname === REGISTRATION_APP_CALLBACK_PATH;
        const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
        const isStart = url.pathname === GITHUB_APP_START_PATH || url.pathname === REGISTRATION_APP_START_PATH;
        if (isStart ? req.method !== 'POST' : req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
        if (!session) return html(res, 401, signInPage(GITHUB_APPS_PAGE), noStore);
        if (!admin && adminNotKnown()) return;
        if (!admin) return sendHtml(res, 403, setupProblemPage('Only a fleet admin can create the fleet agents\' GitHub Apps.'), noStore);
        if (!githubAppSetup || !registrationApp) {
          return sendHtml(res, 409, setupProblemPage(factoryUrl
            ? 'This portal does not know its own public address, so GitHub could not send you back here. A factory admin sets it, then you can create the apps.'
            : 'This portal is not pointed at a factory. The fleet agents\' GitHub Apps are created through the factory, which keeps their keys.'), noStore);
        }
        if (isStart) {
          // Only the portal's own pages start a setup: the browser's Origin (or Sec-Fetch-Site) says so, and the
          // body is the chat's form post. Checked before the body is read.
          const origin = String(req.headers.origin ?? '');
          const sameSite = origin ? origin === publicOrigin : req.headers['sec-fetch-site'] === 'same-origin';
          const ctype = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
          if (!sameSite || ctype !== 'application/x-www-form-urlencoded') {
            return sendHtml(res, 403, setupProblemPage('Start each GitHub App from fleet setup in the portal.'), noStore);
          }
          const form = new URLSearchParams(await rawBody(req));
          const role = String(form.get('agent') ?? '');
          const org = settings.new_product.github_org;
          if (forRegistration && GITHUB_ORG_RE.test(org)) {
            const begun = await registrationApp.start(session, org, form.get('replace') === '1', settings.github_app_prefix);
            if (begun.kind === 'problem') return sendHtml(res, begun.status, setupProblemPage(begun.message), noStore);
            return sendHtml(res, 200, registrationPostPage(begun), noStore);
          }
          if (!GITHUB_ORG_RE.test(org)) return sendHtml(res, 409, setupProblemPage('Save the fleet\'s GitHub organization in fleet configuration first. Each GitHub App is created there.'), noStore);
          const started = await githubAppSetup.start(session, role, org, settings.github_app_prefix);
          if (started.kind === 'post') return sendHtml(res, 200, manifestPostPage(started), noStore);
          if (started.kind === 'install') return redirect(res, started.installUrl, noStore);
          return sendHtml(res, started.status, setupProblemPage(started.message), noStore);
        }
        if (forRegistration) {
          const made = await registrationApp.finish(session, url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '');
          setupReads.forget(session.id + ' ');
          return made.kind === 'created' ? sendHtml(res, 200, registrationCreatedPage(made), noStore) : sendHtml(res, made.status, setupProblemPage(made.message), noStore);
        }
        const done = await githubAppSetup.finish(session, url.searchParams.get('code') ?? '', url.searchParams.get('state') ?? '');
        if (done.kind === 'install') return redirect(res, done.installUrl, noStore);
        return sendHtml(res, done.status, setupProblemPage(done.message), noStore);
      }
      if (req.method === 'GET' && url.pathname === '/api/new-product/plan') {
        const plan = newProductPlan(settings, {
          name: url.searchParams.get('name') ?? '',
          scope_id: url.searchParams.get('scope_id') ?? undefined,
        });
        return send(res, plan.configured ? 200 : 409, plan);
      }

      if (req.method === 'GET' && url.pathname === '/api/setup-context') {
        const plan = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
        return send(res, 200, {
          company_name: settings.company_name,
          wordmark: settings.company_name.trim() ? `${settings.company_name.trim()} | Product portal` : 'Product portal',
          isAdmin: admin,
          newProductConfigured: plan.configured,
          missing: plan.configured ? [] : plan.missing.filter((m) => m.key !== 'name'),
          message: plan.configured ? '' : plan.message,
        });
      }

      const isRepoStep = parts[1] === 'products' && Boolean(parts[2]) && parts[3] === 'github' && parts.length === 4;
      if (parts[0] === 'portal-api' && !isRepoStep) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (req.method === 'GET' && url.pathname === '/portal-api/setup-context') {
          const plan = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
          return send(res, 200, {
            principal: session.principal,
            company: settings.company_name,
            newProductConfigured: plan.configured,
            missing: plan.configured ? [] : plan.missing.filter((m) => m.key !== 'name'),
            message: plan.configured ? '' : plan.message,
          });
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/guided-setup') {
          const products = await teamProducts();
          const plan = newProductPlan(settings, { name: 'Example', scope_id: 'example' });
          const testProduct = admin ? await fleetTestProduct() : null;
          const readiness = admin ? await readinessFor(settings, session) : [];
          return send(res, 200, {
            principal: session.principal,
            isAdmin: admin,
            company: settings.company_name,
            newProductConfigured: plan.configured,
            missing: plan.configured ? [] : plan.missing.filter((m) => m.key !== 'name'),
            repoCreation: { allowed: !repoCreationRefusal(settings, admin), message: repoCreationRefusal(settings, admin) },
            choices: setupChoices(products, settings, session.principal, await knownPeople.list(), Boolean(factoryUrl)),
            githubOrigin: githubWebOrigin(),
            maxRepos: resolveConfig().repos.max_per_product,
            ...(admin ? {
              productCount: products.length, settings, readiness, steps: await stepsOfFleet(session, readiness),
              fleetTestProduct: testProduct ? { productId: testProduct.productId, name: testProduct.name, ready: testProduct.repos.length > 0 } : null,
            } : {}),
          });
        }
        if (url.pathname === '/portal-api/fleet-settings') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can read or change the fleet configuration'] });
          if (req.method === 'GET') return send(res, 200, { settings, readiness: await readinessFor(settings, session) });
          if (req.method === 'PUT') {
            try {
              const saved = await adminStore.put(withoutFleetDefaults(await jsonBody(req)), session.principal);
              await thanosSwitches.write();
              const notices = await thanosSwitches.copyToJobs();
              return send(res, 200, { settings: withFleetDefaults(saved), readiness: await readinessFor(withFleetDefaults(saved), session, new Deadline(setupLimitMs)), ...(notices.length ? { notices } : {}) });
            } catch (err) {
              const e = err as { code?: string; errors?: string[]; message?: string };
              if (e.code === 'settings_invalid' || e.code === 'secret_rejected') {
                return send(res, 400, { error: e.code, errors: e.errors ?? [e.message ?? 'invalid settings'] });
              }
              throw err;
            }
          }
          return send(res, 405, { error: 'method_not_allowed' });
        }
        // Whether the fleet can reach a GitHub organization, checked through the fleet's GitHub Apps in the factory
        // (docs/guided-setup.md, "The fleet admin's GitHub organization is checked through the fleet's GitHub Apps").
        if (req.method === 'GET' && url.pathname === '/portal-api/github-org-access') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can check the fleet\'s GitHub organization'] });
          const org = (url.searchParams.get('org') ?? '').trim();
          if (!GITHUB_ORG_RE.test(org)) return send(res, 400, { error: 'validation_failed', errors: ['The GitHub organization should be just its name, like acme.'] });
          const item = factoryReadiness
            ? await factoryReadiness.orgAccessFor(session, org)
            : orgAccessNotChecked(org, `this portal is not pointed at a factory, and the fleet reaches GitHub only through its GitHub Apps there.`);
          return send(res, 200, { org, item });
        }
        // Each fleet agent's GitHub App on the fleet's GitHub organization, for the GitHub Apps step (map demo d8).
        if (req.method === 'GET' && url.pathname === '/portal-api/github-apps') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can create the fleet agents\' GitHub Apps'] });
          const org = settings.new_product.github_org;
          if (!factoryReadiness) return send(res, 200, { org, agents: [], message: 'This portal is not pointed at a factory. The fleet agents\' GitHub Apps are created through the factory, which keeps their keys.' });
          if (!GITHUB_ORG_RE.test(org)) return send(res, 200, { org: '', agents: [], message: 'Save the fleet\'s GitHub organization in fleet configuration first. Each GitHub App is created there.' });
          const read = await factoryReadiness.fleetAppRows(session, org);
          if ('problem' in read) return send(res, 200, { org, agents: [], message: read.problem });
          // The seventh app, which belongs to no agent: a new product's repo is created with it.
          const registration = await registrationApp?.row(session, org);
          return send(res, 200, {
            org, agents: read.rows, canCreate: Boolean(githubAppSetup), githubOrigin: githubWebOrigin(), ...(registration ? { registration } : {}),
            ...(githubAppSetup ? {} : { message: 'This portal does not know its own public address, so GitHub could not send you back here. A factory admin sets it, then you can create the apps.' }),
          });
        }
        // The fleet's monthly budget, split across the six fleet agents on the factory (map demo d9). Fleet admin only.
        if (url.pathname === '/portal-api/fleet-budget') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can see or set the fleet budget'] });
          if (!fleetBudget) return send(res, 200, { agents: [], choices: [], message: 'This portal is not pointed at a factory. The fleet budget is set on the factory.' });
          if (req.method === 'GET') {
            const view = await new FleetBudget(factoryReadiness!).view(session);
            return send(res, 200, 'problem' in view ? { agents: [], choices: [], message: view.problem } : view);
          }
          if (req.method === 'POST') {
            // A JSON body only, so another site's form cannot set it (a cross-site JSON post needs the portal's consent).
            if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
            let b: unknown;
            try { b = await jsonBody(req); } catch { return send(res, 400, { error: 'invalid_json' }); }
            setupReads.forget(session.id + ' '); // the amounts are checked against what the factory says now
            const done = await fleetBudget.set(session, (b as { monthlyUsd?: unknown } | null)?.monthlyUsd);
            return send(res, done.status, { message: done.message, ...(done.results ? { results: done.results } : {}) });
          }
          return send(res, 405, { error: 'method_not_allowed' });
        }
        // What the agents of this fleet version may do, approved as the signed-in person (docs/whats-left.md).
        if (url.pathname === '/portal-api/fleet-approvals') {
          if (!fleetApprovals) return send(res, 409, { message: 'This portal is not pointed at a factory, so there is nothing to approve.' });
          if (req.method === 'GET') {
            const view = await fleetApprovals.view(session, true);
            return 'problem' in view ? send(res, 503, { error: 'not_readable', errors: [view.problem] }) : send(res, 200, view.list);
          }
          if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          const done = await fleetApprovals.approve(session, recordOf(await jsonBody(req)).list, ai ? { how: 'ai', ai: ai.name, words: saidByPerson } : { how: 'sent' });
          return send(res, done.status, done.body);
        }
        // The model of each fleet agent. Fleet admin only, with their own rights on the factory.
        if (url.pathname === '/portal-api/fleet-models') {
          if (!fleetModels) return send(res, req.method === 'GET' ? 200 : 409, { agents: [], choices: [], message: 'This portal is not pointed at a factory. The agents\' models are chosen on the factory.' });
          if (req.method === 'GET') {
            const view = await fleetModels.view(session);
            return send(res, 200, 'problem' in view ? { agents: [], choices: [], message: view.problem } : view);
          }
          const done = await fleetModels.set(session, recordOf(await jsonBody(req)).models);
          setupReads.forget(session.id + ' ');
          return send(res, done.status, { message: done.message, ...(done.results ? { results: done.results } : {}) });
        }
        // Tessa's and Thanos's CI jobs, for every product at once: for products added before, or by someone who may not set policy.
        if (url.pathname === '/portal-api/agent-jobs' && req.method === 'POST') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can let Tessa and Thanos start their CI jobs'] });
          // A JSON body only, so another site's form cannot do it.
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          if (!appSetupFactory) return send(res, 200, { message: 'This portal is not pointed at a factory, so there is nothing to allow.' });
          setupReads.forget(session.id + ' ');
          const problems = await appSetupFactory.allowAgentJobs(session, await deps.registry.list(), jobsBranch());
          // One of the two may do it now and the other not: done in part.
          const part = problems.length === 1 && /^(Tessa|Thanos): /.test(problems[0]!);
          return problems.length ? send(res, part ? 207 : whyStatus(problems.join(' ')), { message: `Not everything was allowed. ${problems.join('. ')}.` })
            : send(res, 200, { message: 'Tessa and Thanos may now start their CI jobs for every product.' });
        }
        // A fleet admin approves once that each product gets its own team on the factory (docs/factory-teams.md).
        if (parts[1] === 'setup-approval' && (parts.length === 2 || (parts.length === 3 && parts[2] === 'resume'))) {
          if (!productTeams) return send(res, 409, { message: 'This portal is not pointed at a factory, so there is nothing to approve.' });
          if (req.method === 'GET' && parts.length === 2) return send(res, 200, await productTeams.view(session));
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          const done = parts.length === 3 && req.method === 'POST' ? await productTeams.resume(session)
            : parts.length === 2 && req.method === 'PUT' ? await productTeams.approve(session, recordOf(await body(req)).perDay)
              : parts.length === 2 && req.method === 'DELETE' ? await productTeams.withdraw(session) : null;
          setupReads.forget(session.id + ' ');
          return done ? send(res, done.status, { message: done.message }) : send(res, 405, { error: 'method_not_allowed' });
        }
        // The factory lets product teams set up repos with one GitHub sign-in (docs/github-repo-setup.md, "Once for the factory").
        if (url.pathname === '/portal-api/github-sign-in' && req.method === 'POST') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          const setup = await signInSetup(session, settings.new_product.github_org, appSetupFactory);
          if (!setup) return send(res, 200, { message: 'This portal is not an add-on of a factory with the fleet on it, so there is nothing to allow.' });
          const problem = await allowSignIn((method, path, body) => appSetupFactory!.request(session, method, path, body), setup);
          setupReads.forget(session.id + ' ');
          return problem ? send(res, whyStatus(problem), { message: `The GitHub sign-in is not allowed yet: ${problem}.` }) : send(res, 200, { message: 'The factory now allows the GitHub sign-in.' });
        }
        // Lets the portal wake Flo when work stands still (docs/flow-handoff.md, "Lost wakes"). The secret is made here and shown nowhere.
        if (url.pathname === '/portal-api/flow-hook' && req.method === 'POST') {
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          if (!flowHook) return send(res, 200, { message: 'This portal does not look after runs by itself, so there is nothing to set up.' });
          setupReads.forget(session.id + ' ');
          const problem = await setUpFlowHook(session, true);
          setupReads.forget(session.id + ' ');
          return problem ? send(res, whyStatus(problem), { message: `Lost work is not picked up by itself yet: ${problem}.` })
            : send(res, 200, { message: 'Done. When work stands still, the portal now wakes Flo again by itself.' });
        }
        // Lets Cody work in the repos of every product, with the admin's own rights on the factory (docs/guided-setup.md).
        if (url.pathname === '/portal-api/cody-repos') {
          if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
          if (!String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(res, 415, { error: 'unsupported_media_type' });
          setupReads.forget(session.id + ' ');
          const done = await allowCody(session, await productRepos(), true);
          setupReads.forget(session.id + ' ');
          return send(res, done.state === 'ready' ? 200 : 409, { state: done.state, message: `${done.detail}.` });
        }
        // Thanos environment for a product, recorded from guided setup (#108). Fleet admin only.
        if (parts[1] === 'thanos-environments' && parts[2] && parts.length === 3) {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ["only a fleet admin can see or set up Thanos's environment for a product"] });
          const productId = decodePathSegment(parts[2]);
          if (!(await deps.registry.get(productId))) return send(res, 404, { error: 'product_not_found' });
          if (req.method === 'GET') return send(res, 200, await productEnvironmentView(stateDir, productId, (await fleetTestProduct())?.productId));
          if (req.method === 'PUT') {
            let bodyJson: unknown;
            try { bodyJson = await jsonBody(req); } catch (err) {
              // JSON null, a JSON array and a body over the limit get their own 400 or 413 answer.
              if (err instanceof RequestBodyNotObjectError || err instanceof RequestBodyTooLargeError || err instanceof RequestBodyTooDeepError) throw err;
              return send(res, 400, { error: 'environment_invalid', errors: ['the request body must be JSON'] });
            }
            const out = await saveProductEnvironment(stateDir, productId, bodyJson);
            if (out.status === 200) { thanosChecks.forget(''); await thanosSwitches.write(productId); }
            return send(res, out.status, out.body);
          }
          return send(res, 405, { error: 'method_not_allowed' });
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/scope-available') {
          const id = url.searchParams.get('id') ?? '';
          if (!SCOPE_RE.test(id)) return send(res, 200, { id, available: false, reason: 'invalid' });
          // Kept for the fleet's test product (docs/guided-setup.md, "The fleet's test product").
          if (id === FLEET_TEST_PRODUCT_ID) return send(res, 200, { id, available: false, reason: 'reserved' });
          return send(res, 200, { id, available: (await deps.registry.get(id)) === null });
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/repo-check') {
          const input = (await jsonBody(req)) as { repo?: string; connect?: unknown };
          const repo = String(input.repo ?? '').trim();
          if (!isRepoName(repo)) return send(res, 400, { error: 'validation_failed', message: 'repo must be owner/name' });
          // The chat leads to the product's GitHub page after Save, which does it all, so there is nothing to check here.
          if (input.connect === true && await repoSetupOffered(session!, repo.split('/')[0]!)) return send(res, 200, { repo, signIn: true });
          const config = resolveConfig();
          return send(res, 200, await checkRepo({
            repo, inspector: inspectorFor(req, setupDeadline), apps: deps.apps, optionalAgents: config.agents.optional, fetch: fetchFn, deadline: setupDeadline,
          }));
        }
        if (req.method === 'GET' && url.pathname === '/portal-api/new-product/plan') {
          const plan = newProductPlan(settings, {
            name: url.searchParams.get('name') ?? '',
            scope_id: url.searchParams.get('scope_id') ?? '',
          });
          return send(res, 200, plan);
        }
        if (req.method === 'POST' && url.pathname === '/portal-api/products') {
          // It may bring a PRD file. Without one it is no larger than any other body.
          fileRequests.add(req);
          const raw = await rawBody(req);
          readBodies.set(req, raw);
          const input = (await jsonBody(req)) as Record<string, unknown>;
          const config = resolveConfig();
          const kind = input.kind === 'new' || input.kind === 'existing' ? input.kind : undefined;
          // A PRD may come with the product. It is read first, so that a file that cannot be read makes no product.
          let kept: Omit<WaitingPrd, 'productId'> | undefined;
          const given = typeof input.prd === 'string' && input.prd.trim() !== '';
          if (given || (input.file !== undefined && input.file !== null)) {
            const read = await prdOf({ prd: given ? input.prd as string : '', ...(input.file !== undefined && input.file !== null ? { file: fileInJson(input.file) } : {}) }, fileSender(session.principal));
            try {
              kept = { prd: checkedPrd(read.prd, read.file), ...(read.file ? { file: read.file } : {}), by: session.principal, at: new Date().toISOString() };
            } catch (err) {
              const e = err as { code?: string; errors?: string[] };
              if (err instanceof IntakeError) return send(res, 400, { error: err.code, errors: err.errors });
              if (e.code === 'secret_rejected') return send(res, 400, { error: 'prd_secret_rejected', errors: ['The PRD looks like it contains a secret. Take it out.'] });
              throw err;
            }
          } else if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new RequestBodyTooLargeError();
          const done = await saveProductAndStartFlow(session, {
            name: String(input.name ?? ''),
            repos: Array.isArray(input.repos) ? input.repos.map(String) : [],
            techLead: String(input.techLead ?? ''),
            pm: String(input.pm ?? session.principal),
            productId: typeof input.productId === 'string' ? input.productId : undefined,
            purpose: typeof input.purpose === 'string' ? input.purpose : undefined,
            kind,
            owner: session.principal,
            // Only the signed-in person's own true counts. Anything else means no protection.
            ...(input.protectBranch === true && kind === 'existing' && Array.isArray(input.repos) && input.repos.length === 1
              ? { branchProtectionYes: { repo: String(input.repos[0]), confirmedBy: session.principal, confirmedAt: new Date().toISOString() } } : {}),
            costCenter: typeof input.costCenter === 'string' ? input.costCenter : undefined,
          }, config.repos.max_per_product, (p) => { if (kept) waitingPrds.put({ productId: p.productId, ...kept }); });
          const made = done.body.product as Product | undefined;
          if (done.status !== 201 || !made) return send(res, done.status, done.body);
          if (kept) {
            await sendWaitingPrd(made.productId, { principal: session.principal, sessionId: session.id });
          }
          // Where the person's one click on GitHub creates the repo, the page that made the product presses it for them.
          const plan = made.kind === 'new' && done.body.githubStepUrl ? onboardingInput(made, await defaults()) : null;
          const signIn = Boolean(plan?.ready && !(plan.template && plan.visibility === 'internal') && await repoSetupOffered(session));
          return send(res, 201, { ...done.body, ...(kept ? { prd: waitingPrds.get(made.productId) ? 'kept' : 'sent' } : {}), ...(signIn ? { githubSignIn: true } : {}) });
        }
        // The fleet's test product (docs/guided-setup.md, "The fleet's test product"). Fleet admin only. Made from the
        // saved new-product guidelines by the same path as any brand-new product, so Thanos and Tessa are checked
        // against it. Product teams' lists leave it out.
        if (url.pathname === '/portal-api/fleet-test-product') {
          if (!admin) return send(res, 403, { error: 'forbidden', errors: ["only a fleet admin can see or create the fleet's test product"] });
          if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' });
          if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
            return send(res, 415, { error: 'unsupported_media_type' });
          }
          const plan = newProductPlan(settings, { name: FLEET_TEST_PRODUCT_NAME, scope_id: FLEET_TEST_PRODUCT_ID });
          /** The product has no repo, and only the one GitHub sign-in creates it. */
          const waitsForSignIn = async (p: Product): Promise<boolean> =>
            isToCreate(p) && !p.repoSetups?.some((x) => x.createdNow || x.apps.length) && await signInOffer(session) !== 'unknown';
          const viewOf = async (p: Product | null, status: number) => {
            const environment = p ? await productEnvironmentView(stateDir, p.productId) : null;
            // Account and credential reference are not in the guidelines; only cloud, region and environment are offered.
            const prefill = environment && !environment.recorded ? cloudPrefill(settings.cloud) : null;
            const githubStepUrl = p && (!p.flowRun || !isUnfinished(p.flowRun.state)) && await waitsForSignIn(p) ? repoSetupPath(p.productId) : '';
            return { status, body: { product: p, flowRun: p?.flowRun ?? null, repoQuestion: p ? repoQuestion(p) : null, plan, environment, prefill,
              ...(githubStepUrl ? { githubStepUrl } : {}) } as Record<string, unknown> };
          };
          const idTaken = (p: Product | null) => Boolean(p && !p.fleetTest);
          const takenAnswer = () => ({ status: 409, body: { error: 'fleet_test_product_id_taken', errors: [`A product team's product already uses the id ${FLEET_TEST_PRODUCT_ID}, so the fleet's test product cannot be made with it.`] } });
          if (req.method === 'GET') {
            const found = await deps.registry.get(FLEET_TEST_PRODUCT_ID);
            if (idTaken(found)) { const a = takenAnswer(); return send(res, a.status, a.body); }
            const a = await viewOf(found ? await onPage(withFreshFlowRun(found, session), found) : null, 200);
            return send(res, a.status, a.body);
          }
          try { await jsonBody(req); } catch (err) {
            if (err instanceof RequestBodyTooLargeError) throw err;
            // An empty body, {} or anything else: the test product takes nothing from the request.
          }
          // Two POSTs at once get the same answer: the second waits for the first instead of registering again.
          const earlier = testProductInFlight;
          if (earlier) { const a = await earlier; return send(res, a.status, a.body); }
          const work = (async (): Promise<{ status: number; body: Record<string, unknown> }> => {
            const found = await deps.registry.get(FLEET_TEST_PRODUCT_ID);
            if (idTaken(found)) return takenAnswer();
            if (found) {
              const fresh = await withFreshFlowRun(found, session);
              if (!['failed', 'unknown', 'lost'].includes(fresh.flowRun?.state ?? '') || await waitsForSignIn(fresh)) return viewOf(fresh, 200);
              // Flo's run failed: start it again with the same defaults and record the new run.
              const shown = await productLock.run(fresh.productId, async () => {
                const now = await deps.registry.get(fresh.productId) ?? fresh;
                if (!['failed', 'unknown', 'lost'].includes(now.flowRun?.state ?? '')) return now;
                if (githubRepoSetup?.busy(now.productId)) return null;
                const flowRun = await flowRunner.start({
                  product: now,
                  authorization: { principal: session.principal, sessionId: session.id },
                  defaults: await defaults(),
                });
                const saved = await deps.registry.get(now.productId) ?? now;
                return saved.flowRun?.runId === flowRun.runId ? saved : deps.registry.recordFlowRun(now.productId, flowRun);
              });
              if (!shown) return { status: 409, body: { error: 'flow_running', errors: [REPO_BUSY] } };
              return viewOf(shown, 200);
            }
            const done = await saveProductAndStartFlow(session, {
              name: FLEET_TEST_PRODUCT_NAME,
              repos: [],
              techLead: session.principal,
              pm: session.principal,
              productId: FLEET_TEST_PRODUCT_ID,
              purpose: "The fleet's test product, made from the fleet admin's new-product guidelines, for checking Thanos's environment and Tessa's tests.",
              kind: 'new',
              owner: session.principal,
              fleetTest: true,
            }, resolveConfig().repos.max_per_product);
            if (done.status !== 201) return done;
            return viewOf(done.body.product as Product, 201);
          })();
          testProductInFlight = work;
          try {
            const a = await work;
            return send(res, a.status, a.body);
          } finally {
            if (testProductInFlight === work) testProductInFlight = null;
          }
        }
        if (!session && parts[1] === 'products') return send(res, 401, SIGN_IN_FIRST);
        if (req.method === 'GET' && parts[1] === 'products' && !parts[2]) {
          const products = (await teamProducts()).filter((p) => isProductMember(p, session.principal));
          return send(res, 200, { products });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts.length === 3) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          const shown = await onPage(withFreshFlowRun(saved, session), saved);
          const connect = await onPage(connectUrl(session, shown), '');
          return send(res, 200, { product: shown, flowRun: shown.flowRun ?? null, ...startAgain(shown), repoQuestion: questionOf(shown, connect), ...(connect ? { connectUrl: connect } : {}) });
        }
        // What the product team says about the product's repo when Flo cannot go on by herself (docs/guided-setup.md,
        // "When a new product's repo already exists"). Every answer that starts Flo is under the company's rule.
        if (req.method === 'POST' && parts[1] === 'products' && parts[2] && parts[3] === 'repo' && parts.length === 4) {
          const found = await deps.registry.get(parts[2]);
          if (!found) return send(res, 404, { error: 'product_not_found' });
          const input = (await jsonBody(req)) as { action?: unknown; repoName?: unknown; protectBranch?: unknown; repo?: unknown };
          const no = (status: number, error: string, message: string) => send(res, status, { error, errors: [message] });
          if (!REPO_ACTIONS.includes(String(input.action))) return no(400, 'validation_failed', `action must be one of ${REPO_ACTIONS.join(', ')}`);
          const answer = async (product: Product, more: Record<string, unknown> = {}) =>
            send(res, 200, { product, flowRun: product.flowRun ?? null, ...startAgain(product), repoQuestion: questionOf(product, await onPage(connectUrl(session, product), '')), ...more });
          const refusal = repoCreationRefusal(settings, await isAdmin(req));
          const mayAlways = ['leave', 'other-repo', 'drop-repo'].includes(String(input.action));
          if (refusal && !mayAlways && !found.reposToProve?.length && !makesNoRepo(found)) return no(403, 'repo_creation_not_allowed', refusal);
          await withFreshFlowRun(found, session);
          const offered = input.action === 'rename' && await signInOffer(session) !== 'unknown';
          // Looked at and written in one go, so that a refused decision changes nothing and none is taken on an old answer.
          // Awaited here: an error must reach this request's catch, or it ends the whole portal.
          return await productLock.run(found.productId, async () => {
            const saved = await deps.registry.get(found.productId) ?? found;
            const question = repoQuestion(saved);
            const asksForRepo = Boolean(saved.reposToProve?.length);
            // Showing that an existing repo is the team's neither creates a repo nor changes one, unless it is to be protected.
            if (refusal && !mayAlways && !makesNoRepo(saved) && (!asksForRepo || saved.branchProtectionYes)) return no(403, 'repo_creation_not_allowed', refusal);
            // A check that got stuck does not keep the team from trying again; what it answers later is not used.
            const working = Boolean(saved.flowRun && isUnfinished(saved.flowRun.state) && !(asksForRepo && saved.flowRun.state === 'stuck'));
            const busy = Boolean(githubRepoSetup?.busy(saved.productId));
            const start = async (product: Product, prove: boolean) => {
              const flowRun = await flowRunner.start({
                product, authorization: { principal: session.principal, sessionId: session.id }, defaults: await defaults(),
                ...(prove ? { proveOwnership: true as const } : {}), ...(sdlcWanted(product) ? { askSdlc: true as const } : {}),
              });
              return answer(await deps.registry.get(product.productId) ?? product, { flowRun });
            };
            const claimedByOther = async (repo: string) => {
              const holder = await deps.registry.productForRepo(repo);
              return Boolean(holder && holder.productId !== saved.productId);
            };
            if (input.action === 'leave') {
              if (saved.kind === 'new' || !saved.branchProtectionYes || saved.branchProtected) return no(409, 'nothing_to_decide', 'There is nothing to decide about this repo now.');
              return answer(await deps.registry.recordRepo(saved.productId, { branchProtectionYes: null }));
            }
            if (input.action === 'code' || input.action === 'check') {
              if (!question || (saved.kind === 'new' && working)) return no(409, 'nothing_to_decide', 'There is nothing to decide about this repo now.');
              if (question.kind === 'claimed' || await claimedByOther(question.repo)) return no(409, 'repo_claimed', repoClaimedText(question.repo));
              if (input.action === 'code') return answer(saved, { proof: { repo: question.repo, ...repoOwnership.issue(saved.productId, question.repo, session.principal, sdlcFor(saved) === question.repo) } });
              if (working) return no(409, 'flow_running', 'Flo is still working on this product. Check again when she is done.');
              if (busy) return no(409, 'flow_running', REPO_BUSY);
              if (!provenCheck(saved, question.repo) && !repoOwnership.open(saved.productId, question.repo, session.principal)) {
                return no(409, 'code_needed', 'You have no code for this repo, or it has expired. Get a new one.');
              }
              // Protecting a repo Flo did not create needs its own yes, from the person asking now.
              const next = saved.kind !== 'new' || saved.repos.length ? saved : await deps.registry.recordRepo(saved.productId, {
                branchProtectionYes: input.protectBranch === true ? { repo: question.repo, confirmedBy: session.principal, confirmedAt: new Date().toISOString() } : null,
              });
              return start(next, true);
            }
            if (working) return no(409, 'flow_running', 'Flo is still working on this product. Try again when she is done.');
            if (busy) return no(409, 'flow_running', REPO_BUSY);
            if (input.action === 'rename') {
              if (saved.kind !== 'new' || saved.repos.length) return no(409, 'nothing_to_decide', 'This product already has its repo, so its name is not changed here.');
              const repoName = typeof input.repoName === 'string' ? input.repoName.trim() : '';
              const problem = repoNameProblem(repoName);
              if (problem) return no(400, 'repo_name_invalid', problem);
              const plan = planNewProduct(await defaults(), { name: saved.name, scope_id: saved.productId, repo_name: repoName });
              if (!plan.configured) return no(409, 'new_product_not_configured', 'Fleet configuration is not complete, so Flo cannot create a repo yet.');
              if (await claimedByOther(plan.repo!)) return no(409, 'repo_claimed', repoClaimedText(plan.repo!));
              // Whoever is at GitHub now would come back with the old name.
              githubRepoSetup?.forget(saved.productId, 'renamed');
              if (offered) {
                if (isFactoryFlowRunner(flowRunner)) flowRunner.forgetStart(saved.productId);
                await deps.registry.recordRepo(saved.productId, { repoName, branchProtectionYes: null });
                const renamed = await deps.registry.recordFlowRun(saved.productId, { runId: '', state: 'failed', progress: REPO_RENAMED, startedBy: session.principal });
                return answer(renamed, { githubStepUrl: repoSetupPath(saved.productId) });
              }
              // Whether the name is free on GitHub is known when the repo is created; if it is not, the team is told then.
              return start(await deps.registry.recordRepo(saved.productId, { repoName, branchProtectionYes: null }), false);
            }
            if (input.action === 'other-repo' || input.action === 'drop-repo') {
              const drop = input.action === 'drop-repo';
              if (!asksForRepo || (drop && !saved.repos.length && saved.reposToProve!.length < 2)) return no(409, 'nothing_to_decide', 'There is nothing to decide about this repo now.');
              const repo = typeof input.repo === 'string' ? input.repo.trim() : '';
              if (!drop && !isRepoName(repo)) return no(400, 'validation_failed', 'repo must be owner/name');
              const mine = saved.repos.some((r) => r.toLowerCase() === repo.toLowerCase());
              if (!drop && !mine && await claimedByOther(repo)) return no(409, 'repo_claimed', repoClaimedText(repo));
              const rest = saved.reposToProve!.slice(1).filter((r) => r.toLowerCase() !== repo.toLowerCase());
              githubRepoSetup?.forget(saved.productId, 'other-repo');
              // What the last check said was about the other repo. A result that comes later finds no run to belong to.
              if (isFactoryFlowRunner(flowRunner)) flowRunner.forgetStart(saved.productId);
              // A run about something else goes on: the repos the product has did not change.
              if (saved.flowRun && (!saved.repos.length || saved.flowRun.onboarding?.checksRepo)) {
                await deps.registry.recordFlowRun(saved.productId, { runId: '', state: 'failed', progress: 'The product\'s repo was changed.', startedBy: session.principal });
              }
              await deps.registry.recordRepo(saved.productId, {
                // A repo the product has already is not asked for again.
                reposToProve: drop || mine ? rest : [repo, ...rest],
                ...(!drop && !mine && sameRepo(saved.mainRepo, saved.reposToProve![0]) ? { mainRepo: repo } : {}),
                // A yes to protecting the other repo says nothing about this one.
                ...(saved.branchProtectionYes ? { branchProtectionYes: null } : {}),
              });
              return answer((await deps.registry.get(saved.productId))!);
            }
            // What is left is `retry`.
            if (question?.kind === 'prove' && mainRepoWaited(saved)) {
              const connect = await onPage(connectUrl(session, saved), '');
              return no(409, 'code_needed', `First show that the repo is your team's. ${connect ? `An admin of the repo signs in with GitHub once: ${portalAddress(req)}${connect}` : 'Get a code for it.'}`);
            }
            const unprotected = saved.kind === 'existing' && saved.branchProtectionYes && !saved.branchProtected && provenCheck(saved, saved.branchProtectionYes.repo);
            if (!unprotected && setupOf(saved)?.state !== 'failed' && !['failed', 'unknown', 'lost'].includes(saved.flowRun?.state ?? '')) return no(409, 'nothing_to_decide', 'Flo has nothing to start again for this product.');
            return start(saved, false);
          });
        }
        if (req.method === 'POST' && parts[1] === 'products' && parts[2] && parts[3] === 'prd' && parts.length === 4) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          if (archieRunner) {
            let claimed = false;
            try {
              const sent = await sentPrd(req);
              if (prdSending.has(saved.productId)) return send(res, 409, { error: 'prd_being_sent', errors: [PRD_BEING_SENT] });
              prdSending.add(saved.productId);
              claimed = true;
              const submitted = await submitPrdToFactoryArchie({
                intake, runs: archieRuns, runner: archieRunner, product: saved,
                actor: session.principal, sessionId: session.id, ...await prdOf(sent, fileSender(session.principal)),
              });
              if (submitted.run.state !== 'failed') waitingPrds.remove(saved.productId);
              return send(res, submitted.run.state === 'failed' ? whyStatus(submitted.run.failure) : 202, {
                session: submitted.session,
                archieRun: publicArchieRun(submitted.run),
                runner: 'factory',
                draft: null,
                url: `/ui/products/${saved.productId}/archie/${submitted.session.id}`,
              });
            } catch (err) {
              if (err instanceof PrdFileError) throw err; // answered at the end, like a file that did not get this far
              if (err instanceof IntakeError) return send(res, 400, { error: err.code, errors: err.errors });
              if ((err as { code?: string }).code === 'secret_rejected') return send(res, 400, { error: 'secret_rejected', errors: ['the PRD looks like it contains a secret'] });
              throw err;
            } finally {
              if (claimed) prdSending.delete(saved.productId);
            }
          }
          try {
            const published = publishAfterSubmit({
              intake,
              drafts,
              revisions,
              productId: saved.productId,
              productName: saved.name,
              actor: session.principal,
              ...await prdOf(await sentPrd(req), fileSender(session.principal)),
            });
            waitingPrds.remove(saved.productId);
            return send(res, 201, {
              session: published.session,
              draft: publicDraft(published.draft),
              history: drafts.history(saved.productId).map((item) => item.revision),
              url: `/ui/products/${saved.productId}/archie/${published.session.id}`,
            });
          } catch (err) {
            if (err instanceof PrdFileError) throw err;
            if (err instanceof IntakeError || err instanceof DraftError) {
              return send(res, 400, { error: err.code, errors: err.errors });
            }
            throw err;
          }
        }
        // The chat about an idea with Flo (docs/archie-intent-map.md, section 12).
        if ((req.method === 'GET' || req.method === 'POST') && parts[1] === 'products' && parts[2] && parts[3] === 'chat' && parts.length === 4) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved || !isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          if (!ideas) return send(res, 409, { error: 'no_factory', errors: ['This portal is not pointed at a factory, so there is no Flo to chat with. Upload a PRD instead.'] });
          const auth = { principal: session.principal, sessionId: session.id };
          const fresh = Promise.all([ideas.refresh(saved.productId, auth, 'page'), refreshProductArchieRuns(saved.productId, session, saved.name)]).then(() => {});
          await onPage(fresh, undefined);
          if (req.method === 'GET') return send(res, 200, ideaView(saved));
          const refused = await stepIdeaChat(ideas, saved, auth, (await jsonBody(req)) as Record<string, unknown>);
          return refused ? send(res, refused.status, { ...refused.body, chat: ideaView(saved) }) : send(res, 200, ideaView(saved));
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'archie' && parts[4] && parts.length === 5) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          let opened = intake.get(parts[4]);
          if (!opened || opened.productId !== saved.productId || opened.actor !== session.principal) {
            return send(res, 404, { error: 'session_not_found' });
          }
          const run = archieRuns.get(opened.id);
          if (run) await onPage(refreshArchie(run, session, saved.name), run);
          opened = intake.get(parts[4]) ?? opened;
          const current = drafts.current(saved.productId);
          const freshRun = archieRuns.get(opened.id);
          return send(res, 200, {
            archieRun: freshRun ? publicArchieRun(freshRun) : null,
            session: opened,
            draft: current ? publicDraft(current) : null,
            history: drafts.history(saved.productId).map(publicDraft),
          });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'drafts' && parts.length === 4) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          await onPage(refreshProductArchieRuns(saved.productId, session, saved.name), undefined);
          const current = drafts.current(saved.productId);
          const latestRun = archieRuns.latestForProduct(saved.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found', ...(latestRun ? { archieRun: publicArchieRun(latestRun) } : {}) });
          return send(res, 200, {
            ...(latestRun ? { archieRun: publicArchieRun(latestRun) } : {}),
            draft: publicDraft(current),
            history: drafts.history(saved.productId).map(publicDraft),
          });
        }
        if (req.method === 'GET' && parts[1] === 'products' && parts[2] && parts[3] === 'drafts' && parts[4] && parts.length === 5) {
          const saved = await deps.registry.get(parts[2]);
          if (!saved) return send(res, 404, { error: 'product_not_found' });
          if (!isProductMember(saved, session.principal)) return send(res, 404, { error: 'product_not_found' });
          const revision = drafts.get(saved.productId, Number(parts[4]));
          if (!revision) return send(res, 404, { error: 'draft_not_found' });
          return send(res, 200, { draft: publicDraft(revision) });
        }
        return send(res, 404, { error: 'not_found' });
      }


      if (parts[1] === 'demos' && (parts[0] === 'ui' || parts[0] === 'api')) {
        const product = await deps.registry.get(parts[2] ?? '');
        const maps = product ? approvedMaps(product.productId) : [];
        const who = session ? { kind: 'person' as const, id: session.principal } : { kind: 'agent' as const, id: String(agent) };
        if (product && session && mayActForTeam(who, product.team)) demoViewers.set(product.productId, session.id);
        const runningAt = product ? await runningAddress(product.productId) : undefined;
        const answer = await answerDemos(demoRecords, stories, SIGNING_AGENTS, {
          method: req.method ?? '', path: parts.slice(4), product: product ?? { productId: '', name: '' }, map: parts[3] ?? '', maps, who, body: () => body(req),
          ...(product ? { costs: runCosts.listByProduct(product.productId), costsNote: whyNoCosts(factoryCosts) } : {}),
          ...(runningAt ? { url: runningAt } : {}),
          // An agent that signs off has no sign-in to wake Flo with; it tells her itself (skills/qa).
          ...(product && session && flowRunner.demoChanged ? { tellFlo: async (change) => {
            try {
              const run = await productLock.run(product.productId, async () => githubRepoSetup?.busy(product.productId) ? null
                : flowRunner.demoChanged!({ product, change, authorization: { principal: session.principal, sessionId: session.id } }));
              if (!run) return 'The product\'s repo is being set up on GitHub now.';
              return run.state === 'failed' || run.state === 'unknown' ? run.failure ?? run.progress : null;
            } catch (err) { logError(req, err); return 'Something went wrong.'; }
          } } : {}),
        });
        if (parts[0] === 'api') return send(res, answer.status, answer.body);
        if (answer.status !== 200) return send(res, answer.status, answer.body);
        const map = fromMapOn(maps, parts[3]!).at(-1)!;
        if (map.mapId !== parts[3]) return redirect(res, `/ui/demos/${encodeURIComponent(product!.productId)}/${encodeURIComponent(map.mapId)}`);
        return html(res, 200, progressPage({ productId: product!.productId, productName: product!.name, mapId: map.mapId, title: mapTitle(map.data), onTeam: mayActForTeam(who, product!.team), ...(runningAt ? { url: runningAt } : {}) }));
      }
      if (req.method === 'GET' && parts[0] === 'ui' && parts[1] === 'products' && parts[3] === 'maps') {
        if (!session) {
          return html(res, 401, signInPage(url.pathname));
        }
        const product = await deps.registry.get(parts[2] ?? '');
        if (!product) return send(res, 404, { error: 'product_not_found' });
        if (!(product.team ?? []).some((m) => m.id === session.principal))
          return send(res, 404, { error: 'comment_forbidden' });
        await onPage(Promise.all([
          refreshProductArchieRuns(product.productId, session, product.name),
          ...(parts.length >= 5 ? [refreshMapArchieRevisions(product.productId, parts[4] ?? '', session, true)] : []),
        ]).then(() => {}), undefined);
        if (parts.length === 4) {
          return html(res, 200, mapsIndexPage({
            productId: product.productId,
            productName: product.name,
            actor: session.principal,
            drafts,
            locks,
            titleOf: (mapId, data) => mapTitle(shownRevision(product.productId, mapId, data).data),
            progress: new Map(progressNow(product.productId).map((p) => [p.map, p])),
          }));
        }
        const mapId = parts[4] ?? '';
        let revision: number | undefined;
        if (parts.length === 7 && parts[5] === 'revisions') {
          revision = Number(parts[6]);
          if (!Number.isInteger(revision) || revision < 1) return send(res, 404, { error: 'not_found' });
        } else if (parts.length !== 5) {
          return send(res, 404, { error: 'not_found' });
        }
        try {
          const held = archieRunner ? archieRevisions.unconfirmed(product.productId, mapId, clockNow()) : null;
          const now = fromMapOn(approvedMaps(product.productId), mapId).at(-1)?.mapId;
          const progress = progressNow(product.productId).find((p) => p.map === now);
          const page = await renderPortalMap({
            productId: product.productId,
            mapId,
            ...(progress && now === mapId ? { progress } : {}),
            actor: session.principal,
            revision,
            revisions,
            drafts,
            locks,
            team: product.team ?? [],
            authorityRoles: resolveConfig((await deps.configs.latest(product.productId))?.overrides ?? {}).approval_rule.roles,
            ...(held ? { send: held.said === undefined ? 'retry' as const : 'none' as const } : {}),
          });
          if (!page) return send(res, 404, { error: 'not_found' });
          const latestRevisionRequest = archieRunner ? archieRevisions.latestSent(product.productId, mapId) : null;
          let shownPage = latestRevisionRequest ? withGoPanel(page, revisionPanel(latestRevisionRequest, held?.id === latestRevisionRequest.id)) : page;
          const talk = revision === undefined && archieRunner && revisions.has(product.productId, mapId) && mapId !== 'initiative' ? talkNow(product, mapId) : null;
          if (talk && (talk.step !== 'closed' || talk.messages.length)) shownPage = withGoPanel(shownPage, talkPanel(talk));
          const lock = revision === undefined || locks.get(product.productId, mapId)?.revision === revision
            ? locks.get(product.productId, mapId)
            : null;
          if (!lock) return html(res, 200, shownPage);
          if (progress) shownPage = withGoPanel(shownPage, progressPanel(product.productId, progress, mapId));
          let shownLock = lock;
          if (flowRunner.refreshRun && (lock.flow.runId || lock.flow.state === 'unknown')) {
            const read = flowRunner.refreshRun(lock.flow, { principal: session.principal, sessionId: session.id }).then((fresh) => {
              const now = locks.get(product.productId, mapId);
              if (fresh === lock.flow || !now || !isDeepStrictEqual(now.flow, lock.flow)) return now ?? lock;
              return (viewStores(lock.flow, fresh) ? locks.setFlow(product.productId, mapId, fresh) : locks.noteFlow(product.productId, mapId, fresh)) ?? lock;
            });
            shownLock = await onPage(read, lock);
          }
          const roles = resolveConfig((await deps.configs.latest(product.productId))?.overrides ?? {}).approval_rule.roles;
          const notYet = await setupOpen(product, session);
          const panel = goPanel({
            productId: product.productId,
            mapId,
            lock: shownLock,
            ...(notYet ? { notYet } : {}),
            canGo: holdsDecisionAuthority(product.team ?? [], session.principal, roles).allowed,
            factoryRunner: isFactoryFlowRunner(flowRunner),
            told: wasTold(shownLock),
            watch: await watchOf(product.productId, mapId),
          });
          return html(res, 200, withGoPanel(shownPage, panel));
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'revision_not_found' || code === 'revision_invalid') return send(res, 404, { error: 'not_found' });
          if (err instanceof MapDrawError) return notDrawn(req, res, err, `/ui/products/${product.productId}/maps`);
          throw err;
        }
      }

      if (req.method === 'GET' && url.pathname === '/ui/products') {
        if (!session) return html(res, 401, signInPage('/ui/products'));
        const products = (await teamProducts()).filter((p) => isProductMember(p, session.principal));
        return html(res, 200, productsPage({
          company: settings.company_name,
          principal: session.principal,
          isAdmin: admin,
          products,
        }));
      }
      // A product's repos with the person's own GitHub authorization (docs/github-repo-setup.md).
      if (url.pathname === GITHUB_REPO_CALLBACK_PATH || (isRepoStep && (parts[0] === 'ui' || parts[0] === 'portal-api'))) {
        const noStore = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' };
        const asJson = parts[0] === 'portal-api';
        if (!session) return asJson ? send(res, 401, SIGN_IN_FIRST) : html(res, 401, signInPage('/ui/products'), noStore);
        const who = { company: settings.company_name, principal: session.principal, isAdmin: admin };
        const isReturn = url.pathname === GITHUB_REPO_CALLBACK_PATH;
        const page = (status: number, { product: p, ...view }: Partial<Omit<RepoSetupState, 'product'>> & { product?: Product }) => {
          const state: RepoSetupState = { ...(p ? { product: { id: p.productId, name: p.name, kind: p.kind ?? 'existing' } } : {}), repos: [], mayAddRepo: false, floWorking: false, ...(p && sdlcFor(p) && !p.sdlcPull?.closed ? { sdlc: sdlcConsent(sdlcFor(p)!) } : {}), ...view };
          return asJson ? send(res, status, req.method === 'GET' ? state : { ...(state.problem ? { error: 'github_step_refused', errors: [state.problem] } : {}), ...state }, noStore) : html(res, status, repoSetupPage({ ...who, state, ...(p ? { product: p, hasPrd: hasPrd(p.productId) } : {}) }), noStore);
        };
        /** A PRD is kept, or one reached Archie: it is not asked for again. */
        function hasPrd(id: string): boolean {
          const run = archieRuns.latestForProduct(id);
          return Boolean(waitingPrds.get(id) || (run && run.state !== 'failed') || drafts.current(id));
        }
        /** The sign-in did all there is to do here, so there is nothing to read on this step's page. */
        const allDone = async (id: string, o: RepoSetupOutcome): Promise<boolean> => {
          const now = await deps.registry.get(id);
          return o.finish.kind === 'done' && !o.flo && !o.floWaits && !o.notKept && !o.goOn && Boolean(now?.repos.length && !now.reposToProve?.length)
            && o.finish.repos.every((r) => !r.problem && r.apps.every((a) => a.result === 'added' || a.result === 'already'));
        };
        const state = isReturn ? url.searchParams.get('state') ?? '' : '';
        const waiting = isReturn ? githubRepoSetup?.waiting(session, state) ?? null : null;
        const over = isReturn && !waiting ? githubRepoSetup?.over(session, state) : null;
        if (over) {
          const p = await deps.registry.get(over.productId);
          if (p && isProductMember(p, session.principal)) {
            return over.why === 'working' ? page(409, { product: p, working: { unanswered: false, msLeft: 0 } })
              : page(400, { product: p, problem: `The repo${over.why === 'renamed' ? '\'s name' : ''} was changed while you were at GitHub, so nothing was done there. Start again.` });
          }
        }
        if (isReturn && !waiting) return page(400, { problem: 'This step was not started from your portal page, was used already, or took longer than ten minutes. The product\'s page shows how it stands.' });
        const productId = waiting?.productId ?? parts[2]!;
        const found = await deps.registry.get(productId);
        /** Starts Flo on the product as it is now, unless someone else did or `still` says that it is not the time. Null: not started. */
        const startFlo = (still: (p: Product) => boolean | Promise<boolean>, mine = false) => productLock.run(productId, async () => {
          const now = await deps.registry.get(productId);
          if (!now || isGoing(now) || !isProductMember(now, session.principal) || (!mine && githubRepoSetup?.busy(productId)) || !await still(now)) return null;
          return flowRunner.start({ product: now, ...(sdlcWanted(now) ? { askSdlc: true as const } : {}), authorization: { principal: session.principal, sessionId: session.id }, defaults: await defaults() });
        });
        const stillCreates = (repo: string) => async (p: Product) => {
          const plan = isToCreate(p) ? await planFor(p) : null;
          return Boolean(plan && 'repos' in plan && sameRepo(plan.repos[0], repo));
        };
        if (waiting && githubRepoSetup) {
          const setup = githubRepoSetup;
          const code = url.searchParams.get('code') ?? '';
          const leave = (outcome?: RepoSetupOutcome) => {
            if (outcome) setup.keep(session, productId, outcome);
            return redirect(res, repoSetupPath(productId), noStore);
          };
          const { before } = waiting;
          /** The repos from here on, with why it stopped at the first one, after what came of those before. */
          const stopped = (repos: string[], message: string) => [notDone(repos[0]!, message), ...repos.slice(1).map((r) => notDone(r))];
          const problem = (message: string, repos = waiting.repos) => {
            if (!before.length) return leave({ repos, finish: { kind: 'problem', message } });
            const rows = [...before, ...stopped(waiting.repos, message)];
            return leave({ repos: rows.map((r) => r.repo), finish: { kind: 'done', repos: rows } });
          };
          if (!found || !isProductMember(found, session.principal)) { setup.drop(state); return leave(); }
          if (!code) { setup.drop(state); return problem(`GitHub was not given your authorization${before.length ? ` for ${waiting.repos[0]}` : ''}, so nothing was changed${before.length ? ' there' : ''}.`); }
          await onPage(withFreshFlowRun(found, session), found);
          // Everything is looked at again before the code is used: the person may have been at GitHub for minutes.
          const taken = await productLock.run(productId, async () => {
            const now = await deps.registry.get(productId);
            const plan = now && isProductMember(now, session.principal) ? await planFor(now) : null;
            const claimed = plan && 'repos' in plan ? plan.taken.filter((r) => sameRepo(r, waiting.repos[0])) : [];
            const why = !now || !plan ? 'You are no longer on this product\'s team, so nothing was changed.'
              : !('repos' in plan) ? plan.problem
                : claimed.length ? claimed.map(repoClaimedText).join(' ')
                  : Boolean(plan.create) !== waiting.create || !plan.repos.some((r) => sameRepo(r, waiting.repos[0])) ? 'The product\'s repo was changed while you were at GitHub, so nothing was done there. Start again.'
                    : isGoing(now) ? 'Flo is working on this product now, so nothing was changed. Try again when she is done.' : '';
            if (why) { setup.drop(state); return { why, repos: plan && 'repos' in plan ? plan.repos : waiting.repos }; }
            const mine = setup.take(session, state);
            // Loaded twice: the other request says what came of it. Someone else's: this one is not used.
            if (!mine && setup.waiting(session, state)) { setup.drop(state); return { why: REPO_BUSY, repos: waiting.repos }; }
            return mine;
          });
          if (!taken) return leave();
          if ('why' in taken) return problem(taken.why, taken.repos);
          let answered = true;
          let next = '';
          let outcome: RepoSetupOutcome;
          try {
            const finish = await setup.finish(session, taken, { code, state });
            answered = !(finish.kind === 'problem' && finish.unanswered);
            const repo = taken.repos[0]!;
            const rest = taken.repos.slice(1);
            const result = finish.kind === 'done' ? finish.repos[0]! : null;
            outcome = { repos: [...taken.before.map((r) => r.repo), repo], finish };
            // GitHub's side is done. What fails from here on is said next to it, and does not hide it.
            if (result || (finish.kind === 'problem' && finish.used)) {
              const createdNow = result?.createdNow ?? (finish.kind === 'problem' ? finish.createdNow : undefined);
              // The page the person came from, and what is left, said it.
              const before = await deps.registry.get(productId);
              const toldBoard = Boolean(before && sameRepo(sdlcFor(before), repo));
              try {
                await deps.registry.recordRepo(productId, { repoSetup: {
                  repo, by: session.principal, ...(finish.login ? { githubLogin: finish.login } : {}), at: new Date().toISOString(),
                  ...(createdNow === undefined ? {} : { createdNow }), ...(finish.kind === 'problem' ? { refused: finish.used } : {}), ...(toldBoard ? { toldBoard: true as const } : {}), apps: result?.apps ?? [],
                } });
              } catch (err) { logError(req, err); outcome.notKept = true; }
            }
            // A repo that was there before is registered now: GitHub said that this person is an admin of it.
            if (!taken.create && result?.admin && (await deps.registry.get(productId))?.reposToProve?.some((r) => sameRepo(r, repo))) {
              try {
                await deps.registry.claimAdminRepo(productId, repo);
                await productTeams?.sync({ sessionId: session.id }, productId);
              } catch (err) {
                if (!(err instanceof RegistrationError)) logError(req, err);
                result.problem = err instanceof RegistrationError ? repoClaimedText(repo) : `What was done on GitHub for ${repo} is done, but the portal could not register the repo. Do this step again.`;
              }
            }
            if (rest.length || taken.before.length) {
              // A repo this person may not add does not hold up the others. Anything else that went wrong would go wrong for them too.
              const stops = finish.kind === 'problem' && !['not_repo_admin', 'repo_missing'].includes(finish.used ?? '');
              const login = finish.login ? { login: finish.login } : {};
              const rows = [...before, { ...(result ?? notDone(repo, ...(finish.kind === 'problem' ? [finish.message, finish.used] as const : []))), ...login }];
              if (rest.length && stops) rows.push(...rest.map((r) => notDone(r)));
              else if (rest.length && before.length + 1 >= REPOS_AT_ONCE) outcome.goOn = rest;
              else if (rest.length) {
                const started = await setup.start(session, { productId, repos: rest, before: rows });
                if (started.kind === 'go') next = started.url;
                else rows.push(...stopped(rest, started.message));
              }
              if (!stops || before.length) outcome = { ...outcome, repos: rows.map((r) => r.repo), finish: { kind: 'done', ...(finish.login ? { login: finish.login } : {}), repos: rows } };
            }
            // While the factory may still be working on the product nobody starts her.
            if (answered && !next && !outcome.goOn && (!taken.create || result || (finish.kind === 'problem' && finish.repoExists))) {
              // Flo knows a repo that was created for the product by its mark and goes on with it, once her app is on it. Before that she would take it for someone else's.
              const flo = taken.create && result ? result.apps.find((a) => a.name === 'Flo')?.result : 'already';
              if (flo !== 'added' && flo !== 'already') outcome.floWaits = true;
              else {
                try {
                  // At a repo that is someone else's she stops, and the team is asked whose it is, as when she meets it herself.
                  const run = await startFlo(taken.create ? stillCreates(repo) : floIsDue, true);
                  if (run && (result || !taken.create)) outcome.flo = run.state === 'failed' ? run.failure ?? run.progress : '';
                } catch (err) { logError(req, err); outcome.flo = 'Something went wrong while Flo was started, so it is not known whether she did. The product\'s page shows it.'; }
              }
            }
          } finally {
            if (answered) setup.release(productId); else setup.leaveHeld(productId);
          }
          // GitHub knows the person now, so it sends them straight back for the next repo.
          if (next) return redirect(res, next, noStore);
          if (!await allDone(productId, outcome)) return leave(outcome);
          setup.keep(session, productId, outcome);
          return redirect(res, `/ui/products/${encodeURIComponent(productId)}`, noStore);
        }
        if (!found) return send(res, 404, { error: 'product_not_found' });
        if (!isProductMember(found, session.principal)) return asJson ? send(res, 404, { error: 'product_not_found' }) : html(res, 404, intakeForbiddenPage(who));
        if (!appSetupFactory) return page(409, { product: found, problem: 'This portal is not pointed at a factory, so it does not know the fleet\'s GitHub Apps.' });
        const saved = await onPage(withFreshFlowRun(found, session), found);
        const step = await repoStep(session, saved);
        if ('problem' in step) return page(step.status, { product: saved, problem: step.problem });
        const { going, plan, create, readRepos, maxRepos, offeredFor, offerFor, cannotMake, floCanStart } = step;
        if (req.method === 'POST') {
          const given = asJson ? recordOf(await jsonBody(req)) : null;
          const form = given ? new URLSearchParams(Object.entries(given).filter((e): e is [string, string] => typeof e[1] === 'string')) : isForm(req) ? new URLSearchParams(await rawBody(req)) : null;
          const action = form?.get('action');
          const no = (status: number, text: string) => page(status, { product: saved, problem: text });
          const noSignIn = async (repo: string) => {
            const offer = await offerFor(repo);
            return cannotMake || noSignInText(offer === 'ready' ? 'unknown' : offer, repo.split('/')[0]!);
          };
          if (asJson && action === 'github') return send(res, 403, { error: 'person_only', errors: ['Only the person can sign in to GitHub, in their own browser. Give them the link.'], url: portalAddress(req) + repoSetupPath(productId) }, noStore);
          if (asJson && !['flo', 'add-repo', 'leave-out'].includes(action ?? '')) return no(400, 'action must be flo, add-repo or leave-out.');
          if (going || githubRepoSetup?.busy(productId)) return no(409, 'Flo is still working on this product, or its repo is being created now. Try again when that is done.');
          /** The page is shown again, or the product's; a call gets how things stand now. */
          const did = async (to: string) => {
            if (!asJson) return redirect(res, to, noStore);
            const now = await deps.registry.get(productId) ?? saved;
            const after = await repoStep(session, now);
            return 'problem' in after ? page(200, { product: now }) : page(200, { product: now, ...await after.view() });
          };
          // Why Flo is not started now, and what can be done instead.
          const notNow = (): string => {
            const sign = `${portalAddress(req)}${repoSetupPath(productId)}`;
            const setup = setupOf(saved);
            if (setup?.pull) return `Flo is started already. ${setup.why} ${nextLookText(setup.pull, sdlcLook(saved))}${asJson ? ` Look now: POST /portal-api/products/${productId}/repo with {"action":"retry"}.` : ''}`;
            if (setup?.state === 'failed') return `The product has its repo already, but Flo did not finish setting it up: ${setup.why} Start her again${asJson ? `: POST /portal-api/products/${productId}/repo with {"action":"retry"}.` : ' from the product\'s page.'}`;
            const waits = mainRepoWaited(saved) ? saved.reposToProve ?? [] : [];
            if (waits.length) return `${listOf(waits)} ${waits.length > 1 ? 'are' : 'is'} not connected to this product yet, and Flo starts after that. An admin of the repo connects it: ${sign}`;
            if (floIsDue(saved)) return `Some repos still have to be connected, and Flo starts after the last one. Go on at ${sign}`;
            return `Flo was told about every repo of this product already, so there is nothing to start.${asJson ? ` What is left: GET /api/products/${productId}/enablement.` : ''}`;
          };
          if (action === 'flo' && !create && !floCanStart) return no(409, `${notNow()} Nothing was changed.`);
          // Flo creates no repo: before one is made for the product, the sign-in is the only way on.
          if (action === 'flo' && create && !saved.repoSetups?.some((x) => (x.createdNow || x.apps.length) && sameRepo(x.repo, plan.repos[0]!))) {
            return no(409, `Flo does not create repos. The repo is created with one GitHub sign-in: ${portalAddress(req)}${repoSetupPath(productId)} Nothing was changed.`);
          }
          if (action === 'flo' && (create || floCanStart)) {
            githubRepoSetup?.clear(session, productId);
            await startFlo(create ? stillCreates(plan.repos[0]!) : floIsDue);
            return did(`/ui/products/${encodeURIComponent(productId)}`);
          }
          if ((action === 'add-repo' || action === 'leave-out') && !create) {
            const repo = (form!.get('repo') ?? '').trim();
            if (action === 'add-repo') {
              if (!isRepoName(repo)) return no(400, 'Write the repo as owner/name, like acme/widget-shop.');
              if (!await offeredFor(repo)) return no(409, `${await noSignIn(repo)} Nothing was changed.`);
              const holder = await deps.registry.productForRepo(repo);
              if (holder && holder.productId !== productId) return no(409, repoClaimedText(repo));
            }
            const why = await productLock.run(productId, async () => {
              const now = await deps.registry.get(productId);
              if (!now || isGoing(now) || githubRepoSetup?.busy(productId)) return REPO_BUSY;
              const open = now.reposToProve ?? [];
              const known = [...now.repos, ...open];
              if (action === 'add-repo') {
                if (known.some((r) => sameRepo(r, repo))) return '';
                if (known.length >= maxRepos) return `A product can have at most ${maxRepos} repos.`;
                await deps.registry.recordRepo(productId, { reposToProve: [...open, repo] });
                return '';
              }
              if (!open.some((r) => sameRepo(r, repo))) return '';
              if (known.length < 2) return 'This is the product\'s only repo, so it stays.';
              githubRepoSetup?.forget(productId, 'other-repo');
              await deps.registry.recordRepo(productId, { reposToProve: open.filter((r) => !sameRepo(r, repo)), ...(sameRepo(now.branchProtectionYes?.repo ?? '', repo) ? { branchProtectionYes: null } : {}) });
              return '';
            });
            return why ? no(409, why) : did(repoSetupPath(productId));
          }
          const repos = action !== 'github' ? [] : create ? plan.repos : connectable(await readRepos(), true).signIn?.repos ?? [];
          if (action !== 'github') return no(409, 'This product\'s repo is not created yet, so no other repo can be added or left out. Nothing was changed.');
          if (!repos.length) return no(409, 'There is no repo of this product to connect, and no agent to add. Nothing was changed.');
          if (!await offeredFor(repos[0]!)) return no(409, `${await noSignIn(repos[0]!)} Nothing was changed.`);
          const started = await githubRepoSetup!.start(session, { productId, repos, ...(create ? { create: { ...create, topics: ['fleet-created', `fleet-made-${repoOwnership.mark(productId)}`] } } : {}) });
          if (started.kind !== 'go') return no(started.status, started.message);
          githubRepoSetup!.clear(session, productId);
          return redirect(res, started.url, noStore);
        }
        return page(200, { product: saved, ...await step.view() });
      }
      if (parts[0] === 'ui' && parts[1] === 'products' && parts[2]) {
        if (!session) return html(res, 401, signInPage(url.pathname));
        const product = await deps.registry.get(parts[2]);
        if (!product) return send(res, 404, { error: 'product_not_found' });
        if (!isProductMember(product, session.principal)) {
          return html(res, 404, intakeForbiddenPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
          }));
        }
        const productView = async (error?: string, prd = '') => {
          const fresh = await onPage(withFreshFlowRun(product, session), product);
          const steps = await onPage<Step[] | null>(stepsOfProduct(session, fresh), null);
          const run = archieRuns.latestForProduct(product.productId);
          const isWorking = Boolean(run && (isUnfinished(run.state) || (run.state === 'unknown' && !neverConfirmed(run))));
          const epics = (drafts.current(product.productId)?.maps ?? []).filter((m) => !m.kept).map((m) => draftMapId(m.epicNumber));
          const locked = locks.list(product.productId);
          const unlocked = listProductMaps(product.productId, drafts).filter((m) => epics.includes(m.mapId) && !locked.some((l) => l.mapId === m.mapId))
            .map(({ mapId, data }) => ({ mapId, repo: strangeRepo(fresh, shownRevision(product.productId, mapId, data).data), changing: Boolean(archieAt(product.productId, mapId)) }));
          const building = progressNow(product.productId).filter((p) => { const l = locks.get(product.productId, p.map); return l && wasTold(l); });
          const stops = await Promise.all(building.filter((p) => p.done < p.total).map(async (p) => ({ mapId: p.map, why: stopOf(await watchOf(product.productId, p.map), locks.get(product.productId, p.map)?.flow) })));
          const stopped = stops.find((x) => x.why);
          const next = nextBox({
            productId: product.productId,
            // Without a factory there are no GitHub Apps to connect, so the box does not ask for that.
            steps: appSetupFactory ? steps : steps?.filter((x) => x.id !== 'connect-github' && x.id !== 'add-agents') ?? null,
            waiting: waitingPrds.get(product.productId),
            repoReady: repoReady(fresh),
            archie: isWorking ? 'working' : run?.state === 'failed' ? 'failed' : 'none',
            ...(run?.state === 'failed' ? { archieWhy: run.failure ?? run.progress } : {}),
            viewer: session.principal,
            open: unlocked.filter((m) => !m.changing && !m.repo).map((m) => m.mapId),
            changing: unlocked.filter((m) => m.changing).map((m) => m.mapId),
            wrong: unlocked.filter((m) => !m.changing && m.repo),
            ...(stopped ? { stopped } : {}),
            notStarted: currentMaps(approvedMaps(product.productId)).map((m) => m.mapId).filter((id) => { const l = locks.get(product.productId, id); return l && !wasTold(l); }),
            building,
          });
          return productPage({
            hasPrd: Boolean(waitingPrds.get(product.productId) || epics.length || locked.length),
            next,
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product: fresh,
            steps,
            draft: drafts.current(product.productId),
            archieRun: archieRuns.latestForProduct(product.productId),
            factoryArchie: Boolean(archieRunner),
            ideaChat: Boolean(ideas),
            repoSetup: Boolean(appSetupFactory),
            connectUrl: await onPage(connectUrl(session, product), ''),
            ...(error ? { error } : {}), prd,
          });
        };
        // One person more or one less, by anyone on the team.
        if (req.method === 'POST' && parts[3] === 'team' && parts.length === 4) {
          const form = isForm(req) ? new URLSearchParams(await rawBody(req)) : new URLSearchParams();
          const wrong = await changeMember(session, product, { add: form.get('member') ?? undefined, remove: form.get('remove') ?? undefined });
          if (wrong) return html(res, wrong.status, await productView(wrong.message));
          // Whoever took themselves off the team cannot open the product any more.
          const left = form.get('remove') === session.principal && !admin;
          return redirect(res, left ? '/ui/products' : `/ui/products/${encodeURIComponent(product.productId)}#team`);
        }
        if (req.method === 'GET' && parts.length === 3) {
          await onPage(refreshProductArchieRuns(product.productId, session, product.name), undefined);
          return html(res, 200, await productView());
        }
        if (req.method === 'GET' && parts[3] === 'chat' && parts.length === 4) {
          if (!ideas) return redirect(res, `/ui/products/${encodeURIComponent(product.productId)}`);
          return html(res, 200, renderSetup(settings.company_name, session.principal, 'idea', admin, product));
        }
        if (req.method === 'POST' && parts[3] === 'prd' && parts.length === 4) {
          let pasted = '', claimed = false;
          try {
            const sent = await sentPrd(req);
            pasted = sent.prd;
            if (prdSending.has(product.productId)) return html(res, 409, await productView(PRD_BEING_SENT, pasted));
            if (!sent.file && !sent.prd.trim() && waitingPrds.get(product.productId)) {
              await sendWaitingPrd(product.productId, { principal: session.principal, sessionId: session.id });
              return redirect(res, `/ui/products/${product.productId}`);
            }
            prdSending.add(product.productId);
            claimed = true;
            const input = await prdOf(sent, fileSender(session.principal));
            const { session: opened } = archieRunner
              ? await submitPrdToFactoryArchie({ intake, runs: archieRuns, runner: archieRunner, product, actor: session.principal, sessionId: session.id, ...input })
              : publishAfterSubmit({ intake, drafts, revisions, productId: product.productId, productName: product.name, actor: session.principal, ...input });
            if (archieRuns.get(opened.id)?.state !== 'failed') waitingPrds.remove(product.productId);
            return redirect(res, `/ui/products/${product.productId}/archie/${opened.id}`);
          } catch (err) {
            const e = err as { errors?: string[]; message?: string; code?: string };
            // What the person pasted is not lost, unless it holds a secret.
            return html(res, err instanceof PrdFileError ? err.status : 400, e.code === 'secret_rejected' && archieRunner
              ? await productView('The PRD looks like it contains a secret.')
              : await productView((e.errors ?? [e.message ?? 'error']).join(' '), e.code === 'secret_rejected' ? '' : pasted), retryHeader(err));
          } finally {
            if (claimed) prdSending.delete(product.productId);
          }
        }
        if (req.method === 'GET' && parts[3] === 'archie' && parts[4] && parts.length === 5) {
          let opened = intake.get(parts[4]);
          if (!opened || opened.productId !== product.productId || opened.actor !== session.principal) {
            return send(res, 404, { error: 'session_not_found' });
          }
          const run = archieRuns.get(opened.id);
          if (run) await onPage(refreshArchie(run, session, product.name), run);
          opened = intake.get(parts[4]) ?? opened;
          const current = drafts.current(product.productId);
          return html(res, 200, archieSessionPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product,
            session: opened,
            archieRun: archieRuns.get(opened.id),
            draft: current,
            history: drafts.history(product.productId),
          }));
        }
        if (req.method === 'GET' && parts[3] === 'drafts' && parts.length === 4) {
          await onPage(refreshProductArchieRuns(product.productId, session, product.name), undefined);
          const current = drafts.current(product.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found' });
          return html(res, 200, draftPage({
            company: settings.company_name,
            principal: session.principal,
            isAdmin: admin,
            product,
            draft: current,
            history: drafts.history(product.productId),
          }));
        }
        if (req.method === 'GET' && parts[3] === 'drafts' && parts[4] === 'maps' && parts[5] && parts.length === 6) {
          const current = drafts.current(product.productId);
          if (!current) return send(res, 404, { error: 'draft_not_found' });
          let page: string | null;
          try { page = await renderDraftMap(product.productId, current, parts[5]); } catch (err) {
            if (!(err instanceof MapDrawError)) throw err;
            return notDrawn(req, res, err, `/ui/products/${product.productId}/drafts`);
          }
          if (!page) return send(res, 404, { error: 'map_not_found' });
          return html(res, 200, page);
        }
        return send(res, 404, { error: 'not_found' });
      }

      // Fleet configuration lives in the guided chat (#103). The old admin form address leads there.
      if (url.pathname === '/ui/admin/settings' && (req.method === 'GET' || req.method === 'POST')) {
        if (!session) return html(res, 401, signInPage(url.pathname));
        if (!admin) return html(res, 403, forbiddenPage(settings.company_name));
        return redirect(res, '/ui/setup?fleet=1');
      }

      // Repairing products registered before #137 (docs/portal-sign-in.md, "Repairing products registered before #137").
      // Fleet admin only, and only on a portal pointed at a factory.
      if (factoryUrl && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'team-repairs' && parts.length === 3 && req.method === 'GET') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can list or repair products with typed team names'] });
        const known = knownFactoryIdentities(await knownPeople.list(), session.principal);
        const products = [];
        for (const p of await deps.registry.list()) {
          const unknownIds = unknownStoredIds(p, known);
          if (unknownIds.length) products.push({ productId: p.productId, name: p.name, ...beforeRepair(p), owner: p.owner ?? null, unknownIds });
        }
        return send(res, 200, { products });
      }
      if (factoryUrl && parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'products' && parts.length === 5
        && parts[4] === 'team-repair' && req.method === 'PUT') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can list or repair products with typed team names'] });
        const id = decodePathSegment(parts[3] ?? '');
        const target = await deps.registry.get(id);
        if (!target) return send(res, 404, { error: 'product_not_found' });
        const known = knownFactoryIdentities(await knownPeople.list(), session.principal);
        const unknownIds = unknownStoredIds(target, known);
        if (!unknownIds.length) {
          return send(res, 409, { error: 'repair_not_needed', errors: ['product ' + id + ' needs no repair: its team, pm and techLead are known factory identities'] });
        }
        const repairBody = (await body(req)) as { team?: TeamMember[] };
        const team = repairBody && typeof repairBody === 'object' ? repairBody.team : undefined;
        const teamErrors = Array.isArray(team) ? validateTeam(team) : ['team must list at least one member'];
        if (teamErrors.length) return send(res, 400, { error: 'registration_invalid', errors: teamErrors });
        const newTeam = team as TeamMember[];
        const unknown = unknownTeamIds({ team: newTeam }, known, false);
        if (unknown.length) return send(res, 400, { error: 'team_not_factory_identity', errors: [unknownTeamIdsMessage(unknown, session.principal)] });
        if (!newTeam.some((m) => m.role === 'product_owner')) {
          return send(res, 400, { error: 'repair_no_product_owner', errors: ['the repaired team must include a product owner, so someone can change the team afterwards'] });
        }
        const before = beforeRepair(target);
        const product = await deps.registry.repairTeam(id, { team: newTeam, ...repairedLeads(target, newTeam, known) });
        await productTeams?.sync({ sessionId: session.id }, id);
        return send(res, 200, { productId: id, product, before, repairedBy: session.principal });
      }
      // Thanos and Tessa on a factory; the access table lets each use only its own addresses.
      if (rule.onFactory) {
        if (rule.path === '/api/agent/tessa-setup') { const out = await agentRecords.tessaSetup(await body(req)); return send(res, out.status, out.body); }
        if (!(await deps.registry.get(params.product!))) return send(res, 404, { error: 'product_not_found' });
        const out = await agentRecords.answer(req.method ?? '', params.product!, parts.slice(4), () => body(req));
        // What he reports is what fleet setup goes by where the portal does not get his credential.
        if (req.method !== 'GET') thanosChecks.forget('');
        return send(res, out.status, out.body);
      }
      if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'settings' && parts.length === 3) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!admin) return send(res, 403, { error: 'forbidden', errors: ['only a fleet admin can read or change the settings'] });
        if (req.method === 'GET') return send(res, 200, settings);
        if (req.method === 'PUT') {
          const saved = await adminStore.put(withoutFleetDefaults(await jsonBody(req)), session.principal);
          await thanosSwitches.write();
          const notices = await thanosSwitches.copyToJobs();
          return send(res, 200, { ...saved, ...(notices.length ? { notices } : {}) });
        }
        return send(res, 404, { error: 'not_found' });
      }

      const creator = deps.repoCreator ?? unconfiguredRepoCreator;
      const commits = deps.firstCommit ?? unconfiguredFirstCommitWriter;
      const visibility = deps.visibility ?? unconfiguredRepoVisibility;

      if (req.method === 'GET' && url.pathname === '/api/setup/new-product/plan') {
        const plan = planNewProduct(await defaults(), {
          name: url.searchParams.get('name') ?? '',
          scope_id: url.searchParams.get('scope_id') ?? slugify(url.searchParams.get('name') ?? ''),
        });
        return send(res, 200, plan);
      }
      if (req.method === 'POST' && url.pathname === '/api/setup/new-product/confirm') {
        return send(res, 409, {
          error: 'save_starts_flow',
          errors: ['Save stores the product and starts a Flo run. The portal does not create repos.'],
        });
      }

      if (req.method === 'GET' && url.pathname === '/settings') {
        return html(res, 200, SETTINGS);
      }
      if (req.method === 'POST' && url.pathname === '/api/qa/gate') {
        const payload = (await body(req)) as { result?: unknown; current_head_sha?: string; productId?: string; attempt_events?: unknown };
        let config: ReturnType<typeof resolveConfig> | undefined;
        if (payload.productId) {
          const named = await deps.registry.get(payload.productId);
          if (!named || !mayUse(named)) return send(res, 404, { error: 'product_not_found' });
          const latest = await deps.configs.latest(payload.productId);
          config = resolveConfig(latest?.overrides ?? {});
        }
        const decision = gateCountedQaResult({
          result: payload.result,
          attempt_events: payload.attempt_events,
          current_head_sha: payload.current_head_sha,
          config,
        });
        return send(res, decision.action === 'hold' ? 400 : 200, decision);
      }
      if (parts[0] !== 'api') return send(res, 404, { error: 'not_found' });
      const st = await costStateFor();

      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'start' && parts.length === 3) {
        const payload = (await body(req)) as { runId?: string; productId?: string };
        if (payload.productId && !mayUse(await deps.registry.get(payload.productId))) return send(res, 404, { error: 'product_not_found' });
        if (!st.ns) {
          if (!payload.productId) return send(res, 400, { error: 'run_invalid', errors: ['productId is required'] });
          const product = await deps.registry.get(payload.productId);
          if (!product) return send(res, 404, { error: 'product_not_found', errors: [`product ${payload.productId} not found`] });
          if (!payload.runId) return send(res, 400, { error: 'run_invalid', errors: ['runId is required'] });
          const run = moduleOffWork.start(payload.runId, product.productId);
          return send(res, 200, { run, charged: false });
        }
        const result = await (costFn(st.ns, 'startWork') as (input: unknown, d: unknown) => Promise<unknown>)(
          payload,
          await billingDeps(),
        );
        return send(res, 200, result);
      }
      if (parts[1] === 'runs' && req.method === 'POST' && parts[2] === 'finish' && parts.length === 3) {
        const payload = (await body(req)) as { runId?: string; productId?: string; costUsd?: number };
        if (!payload.productId) return send(res, 400, { error: 'run_invalid', errors: ['productId is required'] });
        const product = await deps.registry.get(payload.productId);
        if (!mayUse(product)) return send(res, 404, { error: 'product_not_found' });
        if (!product) return send(res, 404, { error: 'product_not_found', errors: [`product ${payload.productId} not found`] });
        const config = resolveConfig((await deps.configs.latest(product.productId))?.overrides ?? {});
        // Where the factory says what runs cost, a report only says what a run was for. Finley's runs are not read there.
        if (factoryCosts?.on && (payload as { agent?: unknown }).agent !== 'finley') {
          if (!agent) return send(res, 403, { error: 'forbidden', errors: ['this portal reads what runs cost from the factory, and only the fleet says what a run was for'] });
          const { errors, ...said } = runPlace(product, payload, knownStories(stories, product.productId, demoRecords.get(product.productId)));
          if (errors.length) return send(res, 400, { error: 'run_invalid', errors });
          if (!(await sayRanFor(product.productId, payload.runId!, said))) return send(res, 400, { error: 'run_invalid', errors: [`run ${payload.runId} belongs to another product`] });
          const row = await runCosts.getByRunId(payload.runId!);
          // A cost that is named is used only until the factory's is known.
          if (row?.factory || payload.costUsd === undefined) {
            if (row?.factory === 'final' && !row.costCenter && st.ns) await chargeRun(row);
            const phase = row?.phase ?? said.phase ?? stories.currentPhase(product.productId);
            const budget = phase === null ? null : phaseBudget(config, runCosts.listByProduct(product.productId), phase);
            return send(res, 200, {
              run: { runId: payload.runId, productId: product.productId, ...(row ? { costUsd: row.costUsd } : {}) }, charged: Boolean((await runCosts.getByRunId(payload.runId!))?.costCenter), charge: null,
              note: row?.factory ? 'the portal reads what this run cost from the factory' : 'the portal reads what this run cost from the factory; it could not yet, and counts it as soon as it can',
              ...(budget && budget.state !== 'no-cap' ? { budget } : {}),
            });
          }
        }
        // With the module off, a report that names no cost is only acknowledged, as before costs were recorded.
        if (!st.ns && payload.costUsd === undefined) return send(res, 200, { run: { runId: payload.runId, productId: payload.productId }, charged: false, charge: null });
        const recorded = await recordRunCost(stories, runCosts, product, config, payload);
        if ('status' in recorded) return send(res, recorded.status, recorded.body);
        const budget = recorded.budget && recorded.budget.state !== 'no-cap' ? { budget: recorded.budget } : recorded.note ? { note: recorded.note } : {};
        if (!st.ns) {
          return send(res, 200, {
            run: { runId: payload.runId, productId: payload.productId, costUsd: payload.costUsd },
            charged: false,
            charge: null,
            ...budget,
          });
        }
        return send(res, 200, { ...await chargeRun(payload), ...budget });
      }
      if (parts[1] === 'cost-centers' && req.method === 'GET' && parts[3] === 'charges' && parts.length === 4) {
        if (!st.ns || !st.charges) return send(res, 404, { error: 'not_found' });
        const costCenter = decodePathSegment(parts[2] ?? '');
        const charges = await st.charges.listByCostCenter(costCenter);
        if (admin) return send(res, 200, { costCenter, charges });
        // Everyone else sees the charges of the products they are on, or whose cost center they own.
        const seen = new Set((await deps.registry.list())
          .filter((p) => p.costCenter === costCenter && (mayUse(p) || (p.costCenterOwner !== undefined && p.costCenterOwner === session?.principal)))
          .map((p) => p.productId));
        if (!seen.size) return send(res, 404, { error: 'cost_center_not_found' });
        return send(res, 200, { costCenter, charges: charges.filter((c) => seen.has((c as { productId: string }).productId)) });
      }
      if (parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'GET' && parts.length === 2)
        return send(res, 200, (await teamProducts()).filter(mayUse));
      if (req.method === 'POST' && parts.length === 2) {
        // File-backed stores only accept slug product ids, so a missing or unreadable
        // __defaults__ record falls back to the shipped defaults.
        let defaultOverrides: ConfigOverrides = {};
        try { defaultOverrides = (await deps.configs.latest('__defaults__'))?.overrides ?? {}; }
        catch { defaultOverrides = {}; }
        const config = resolveConfig(defaultOverrides);
        const raw = (await body(req)) as Record<string, unknown>;
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        // The team may be set only for the signed-in person's own team; without one it is seeded from the PM and tech lead.
        if (Array.isArray(raw.team) && !(raw.team as TeamMember[]).some((m) => m && m.id === session.principal)) {
          return send(res, 403, { error: 'forbidden', errors: ['the signed-in person must be on the team they register'] });
        }
        const errors = unknownRegistrationKeys(raw, COST_PRODUCT_FIELDS).map((k) => `unknown field ${k}`);
        const extra = applyModuleFields(await fleetFor(), raw, errors);
        if (errors.length) throw new RegistrationError(errors);
        const registration = coreRegistration(raw);
        registration.owner = session.principal;
        const teamErrors = await teamIdentityErrors(registration, session.principal);
        if (teamErrors.length) return send(res, 400, { error: 'team_not_factory_identity', errors: teamErrors });
        const product = await deps.registry.register(askForRepos(registration), config.repos.max_per_product, extra);
        await productTeams?.sync({ sessionId: session.id }, product.productId);
        if (st.ns) {
          await (costFn(st.ns, 'requestBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
            { productId: product.productId, requestedBy: product.pm },
            await billingDeps(product.productId),
          );
        }
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional, uxDesignerEnabled(config)), () => randomUUID());
        const asks = questionOf(product, '');
        return send(res, 201, { product: presentProduct(await fleetFor(), product as unknown as Record<string, unknown>), installLinks: links, ...(asks ? { repoQuestion: asks } : {}) });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});
      const shown = presentProduct(st.fleet, product as unknown as Record<string, unknown>);

      // Every address of a product's maps: a signed-in person who is not on the product team gets 404 before the map
      // is looked up and before any lock, revision, body or method check, so the answer never tells someone outside
      // the team whether the map exists or is locked (docs/guided-setup.md, "Check that a signed-in person is on the
      // product team before any other answer on a product's map addresses").
      if (parts[3] === 'maps') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!(product.team ?? []).some((member) => member.id === session.principal))
          return send(res, 404, { error: 'comment_forbidden' });
      }

      if (req.method === 'GET' && parts.length === 3) {
        if (!st.ns) return send(res, 200, { ...shown, product: shown });
        const view = await (costFn(st.ns, 'productCostView') as (productId: string, d: unknown) => Promise<Record<string, unknown>>)(
          id,
          await billingDeps(id),
        );
        return send(res, 200, { ...shown, product: shown, work: view.work, billing: view.billing, costs: view.costs, estimate: view.estimate });
      }
      if (req.method === 'POST' && parts[3] === 'activate' && parts.length === 4) {
        if (!st.ns) {
          const work = moduleOffWork.activate(id);
          return send(res, 200, { product: shown, work, billing: null });
        }
        return send(res, 200, await (costFn(st.ns, 'activateProduct') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id },
          await billingDeps(id),
        ));
      }
      if (st.ns && req.method === 'GET' && parts[3] === 'billing' && parts.length === 4) {
        return send(res, 200, await (costFn(st.ns, 'productCostView') as (productId: string, d: unknown) => Promise<unknown>)(
          id,
          await billingDeps(id),
        ));
      }
      if (st.ns && req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'approve' && parts.length === 5) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        await body(req);
        const record = await (costFn(st.ns, 'approveBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, approvedBy: session.principal },
          await billingDeps(id),
        );
        return send(res, 200, record);
      }
      if (st.ns && req.method === 'POST' && parts[3] === 'billing' && parts[4] === 'withdraw' && parts.length === 5) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        await body(req);
        const record = await (costFn(st.ns, 'withdrawBilling') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, withdrawnBy: session.principal },
          await billingDeps(id),
        );
        return send(res, 200, record);
      }
      if (st.ns && st.estimates && req.method === 'GET' && parts[3] === 'estimates' && parts.length === 4) {
        return send(res, 200, { productId: id, estimate: await st.estimates.latest(id) });
      }
      if (st.ns && st.estimates && req.method === 'GET' && parts[3] === 'estimates' && parts[4] === 'compare' && parts.length === 5) {
        const phase = Number(url.searchParams.get('phase'));
        if (!Number.isSafeInteger(phase) || phase < 1) return send(res, 400, { error: 'estimate_invalid', errors: ['phase must be the number of the phase issue'] });
        const estimate = await st.estimates.latestFor(id, phase);
        if (!estimate) return send(res, 404, { error: 'estimate_not_found', errors: ['no estimate was made for this product'] });
        return send(res, 200, { productId: id, ...(costFn(st.ns, 'compareEstimate') as (e: unknown, p: number, c: unknown) => object)(estimate, phase, runCosts.listByProduct(id)) });
      }
      if (st.ns && st.estimates && req.method === 'POST' && parts[3] === 'estimates' && parts.length === 4) {
        const payload = (await body(req)) as { stories?: number; deployPoints?: number; jurorCount?: number; phase?: number };
        const estimate = await (costFn(st.ns, 'askFinleyEstimate') as (input: unknown, d: unknown) => Promise<unknown>)(
          {
            productId: id,
            stories: payload.stories ?? 1,
            deployPoints: payload.deployPoints,
            jurorCount: payload.jurorCount ?? config.review.juror_count,
            phase: payload.phase,
          },
          {
            registry: deps.registry,
            factory: deps.factory ?? estimateSource(session?.id ?? ''),
            roleAgents: deps.roleAgents,
            store: st.estimates,
            modules: st.fleet.moduleNames,
            nextId: () => randomUUID(),
          },
        );
        return send(res, 200, estimate);
      }
      if (st.ns && req.method === 'GET' && parts[3] === 'costs' && parts.length === 4) {
        return send(res, 200, await (costFn(st.ns, 'productCostView') as (productId: string, d: unknown) => Promise<unknown>)(
          id,
          await billingDeps(id),
        ));
      }
      if (st.ns && req.method === 'POST' && parts[3] === 'costs' && parts[5] === 'approve' && parts.length === 6) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        await body(req);
        const approval = await (costFn(st.ns, 'approveCost') as (input: unknown, d: unknown) => Promise<unknown>)(
          { productId: id, runId: decodePathSegment(parts[4] ?? ''), approvedBy: session.principal },
          await billingDeps(id),
        );
        return send(res, 200, approval);
      }

      // The maps as an AI has to show them to its person before they decide: what counts now, and all of it.
      if (parts[3] === 'maps' && parts.length <= 5 && req.method === 'GET' && session) {
        await onPage(Promise.all([
          refreshProductArchieRuns(id, session, product.name), ...(parts[4] ? [refreshMapArchieRevisions(id, parts[4], session, true)] : []),
        ]).then(() => {}), undefined);
        const shown = (m: NonNullable<ReturnType<typeof resolveProductMap>>) => {
          const lock = locks.get(id, m.mapId);
          // The initiative has no revisions and is not approved.
          const now = m.map.kind === 'epic-map' ? shownRevision(id, m.mapId, m.data) : null;
          return { id: m.mapId, title: now ? mapTitle(now.data) : m.map.title, kind: m.map.kind, revision: now?.revision ?? null, approved: lock ? { at: lock.lockedAt, by: lock.approvedBy, ...(lock.throughAi ? { throughAi: lock.throughAi } : {}) } : null, flo: lock?.flow.state ?? null, url: `${portalAddress(req)}/ui/products/${encodeURIComponent(id)}/maps/${encodeURIComponent(m.mapId)}` };
        };
        if (!parts[4]) return send(res, 200, { productId: id, maps: listProductMaps(id, drafts).map(shown) });
        const found = resolveProductMap({ productId: id, mapId: parts[4], drafts });
        if (!found) return send(res, 404, { error: 'map_not_found' });
        const view = shown(found);
        return send(res, 200, { productId: id, ...view, map: view.revision === null ? found.data : revisions.get(id, found.mapId, view.revision, found.data).data });
      }
      if (parts[3] === 'maps' && parts[5] === 'comments' && parts.length === 6) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const requested = url.searchParams.get('revision');
        const revision = requested ? Number(requested) : undefined;
        if (requested && (!Number.isInteger(revision) || (revision ?? 0) < 1))
          return send(res, 400, { error: 'comment_invalid', errors: ['revision must be a positive integer'] });
        const catalog = portalMapForComments({ productId: id, mapId, revision, revisions, drafts });
        if (!catalog) return send(res, 404, { error: 'not_found' });
        const currentRevision = catalog.map.kind === 'epic-map'
          ? (revision ?? revisions.current(id, mapId, catalog.data).revision)
          : 1;
        if (req.method === 'GET') {
          const list = comments.list(id, mapId, team, actor, catalog.map.kind === 'epic-map' ? currentRevision : undefined);
          return send(res, 200, { productId: id, mapId, revision: currentRevision, comments: list });
        }
        if (req.method === 'POST') {
          if (locks.isLocked(id, mapId))
            return send(res, 409, { error: 'map_locked', errors: ['this epic map is locked'] });
          // Only the product team may comment; checked before the revision-in-progress refusal (section 6).
          if (archieRunner && catalog.map.kind === 'epic-map') assertCanComment(team, actor);
          if (archieRunner && catalog.map.kind === 'epic-map') {
            await refreshMapArchieRevisions(id, mapId, session);
            const latestRequest = archieRevisions.busy(id, mapId);
            if (latestRequest)
              return send(res, 409, { error: 'revision_in_progress', errors: [latestRequest.said !== undefined ? 'Archie is answering a message on this map. Comment again when he has answered.' : `Archie is revising this map from earlier comments${latestRequest.runId ? ` (run ${latestRequest.runId})` : ''}. Comment again when that revision is done.`] });
          }
          if (catalog.map.kind === 'epic-map' && currentRevision !== revisions.current(id, mapId, catalog.data).revision)
            return send(res, 409, { error: 'comment_invalid', errors: ['comment on the current epic map revision'] });
          const input = (await jsonBody(req)) as { target?: CommentTarget; text?: string };
          const target = {
            kind: String(input.target?.kind ?? '') as CommentTarget['kind'],
            id: String(input.target?.id ?? ''),
          };
          if (!targetExists(catalog.map, target.kind, target.id))
            return send(res, 400, { error: 'comment_invalid', errors: ['comment target is not on this map'] });
          revisions.keep(id);
          const comment = comments.add({
            productId: id,
            mapId,
            team,
            actor,
            target,
            text: String(input.text ?? ''),
            revision: currentRevision,
          });
          return send(res, 201, comment);
        }
      }

      if (parts[3] === 'maps' && parts[5] === 'revisions' && parts.length === 6 && req.method === 'GET') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        const team = product.team ?? [];
        comments.list(id, parts[4] ?? '', team, actor);
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (session) await onPage(refreshMapArchieRevisions(id, mapId, session, true), undefined);
        const list = revisions.list(id, mapId, catalog.data);
        const lock = locks.get(id, mapId);
        const latestRequest = archieRunner ? archieRevisions.latestSent(id, mapId) : null;
        return send(res, 200, {
          productId: id,
          mapId,
          ...(archieRunner ? { archieRevision: latestRequest ? publicArchieRevision(latestRequest) : null } : {}),
          current: list[list.length - 1]!.revision,
          locked: Boolean(lock),
          lock,
          revisions: list.map((r) => ({
            revision: r.revision,
            summary: r.summary,
            publishedBy: r.publishedBy,
            publishedAt: r.publishedAt,
          })),
        });
      }

      /** Tells Flo to go on an approved map, for somebody of the team: by the go call, and by the approval that starts the work. */
      type Told = { status: number; body: Record<string, unknown> };
      const tellFlo = async (session: PortalSession, mapId: string, catalog: NonNullable<ReturnType<typeof resolveProductMap>>): Promise<Told> => {
        const actor = session.principal, team = product.team ?? [];
        if (product.flowRun?.onboarding?.checksRepo && product.reposToProve?.includes(product.flowRun.onboarding.checksRepo)
          && isUnfinished(product.flowRun.state) && product.flowRun.state !== 'stuck') {
          return { status: 409, body: { error: 'flow_running', errors: [`Flo is still checking ${product.flowRun.onboarding.checksRepo} for this product. Tell her to go when she is done.`] } };
        }
        const waited = mainRepoWaited(product);
        if (waited) {
          return { status: 409, body: { error: 'repo_not_registered', errors: [`${waited} is not registered for this product yet. First show that it is your team's: open the product and carry on with Flo.`] } };
        }
        const config = resolveConfig((await deps.configs.latest(id))?.overrides ?? {});
        const authority = holdsDecisionAuthority(team, actor, config.approval_rule.roles);
        if (!authority.allowed)
          return { status: 403, body: { error: 'go_refused', errors: [authority.reason || 'only a team member whose role holds decision authority may tell Flo to go'] } };
        // Two goes that arrive together start Flo once: the second waits for the first and returns its record.
        const goKey = `${id}::${mapId}`;
        const answer = (flow: FlowRunRecord, revision: number, alreadyStarted: boolean): Told => ({
          status: flow.state !== 'failed' || alreadyStarted ? 200 : flow.later && flowHook?.ready() ? 202 : whyStatus(flow.failure),
          body: { productId: id, mapId, revision, alreadyStarted, flow, runner: isFactoryFlowRunner(flowRunner) ? 'factory' : 'local-stand-in', href: `/ui/products/${id}/maps/${mapId}` },
        });
        const earlier = goInFlight.get(goKey);
        if (earlier) {
          await earlier;
          const lock = locks.get(id, mapId);
          if (!lock)
            return { status: 409, body: { error: 'map_not_approved', errors: ['approve the map before you tell Flo to go'] } };
          return answer(lock.flow, lock.revision, wasTold(lock));
        }
        let releaseGo = () => {};
        goInFlight.set(goKey, new Promise<void>((resolve) => { releaseGo = resolve; }));
        try {
        const lock = locks.get(id, mapId);
        if (!lock)
          return { status: 409, body: { error: 'map_not_approved', errors: ['approve the map before you tell Flo to go'] } };
        let already = wasTold(lock);
        if (!already && lock.contentHash && hashContent(revisions.get(id, mapId, lock.revision, catalog.data).data) !== lock.contentHash)
          return { status: 409, body: { error: 'map_changed', errors: ['the stored map is not the one that was approved, so Flo was not started. Tell a fleet admin.'] } };
        let flow = lock.flow;
        if (!already) {
          if (githubRepoSetup?.busy(id)) return { status: 409, body: { error: 'flow_running', errors: [REPO_BUSY] } };
          const notYet = await setupOpen(await deps.registry.get(id) ?? product, session);
          if (notYet) return { status: 409, body: { error: 'product_not_set_up', errors: [`${notYet} GET /api/products/${id}/enablement has the call.`] } };
          // Cody works in these repos next. When this person may not allow it, fleet setup says what an admin does; Flo starts either way.
          if (product.repos.length) await new Deadline(deps.pageWaitMs ?? PAGE_WAIT_MS).within(allowCody(session, product.repos), null);
          const run = await productLock.run(id, async () => {
            if (githubRepoSetup?.busy(id)) return null;
            const now = locks.get(id, mapId);
            if (now && wasTold(now)) { already = true; return now.flow; }
            const run = flowRunner.takeOverApprovedMap
              ? await flowRunner.takeOverApprovedMap({
                product: await deps.registry.get(id) ?? product,
                mapId,
                revision: lock.revision,
                authorization: { principal: actor, sessionId: session.id },
                approvedBy: lock.approvedBy,
                approvedRole: lock.role,
                lockedAt: lock.lockedAt,
              })
              : {
                runId: '',
                state: 'failed' as const,
                progress: 'Flo could not start.',
                failure: 'No harness is configured to start a Flo run.',
                startedBy: actor,
              };
            const started: FlowRunRecord = lostWork ? { ...run, goAt: new Date(clockNow()).toISOString() } : run;
            locks.setFlow(id, mapId, started);
            await deps.registry.recordFlowRun(id, started);
            return started;
          });
          if (!run) return { status: 409, body: { error: 'flow_running', errors: [REPO_BUSY] } };
          flow = run;
          await Promise.all([allowJobsFor(session, await deps.registry.get(id)), setUpFlowHook(session)]);
        } else if (flowRunner.refreshRun) {
          flow = await flowRunner.refreshRun(flow, { principal: actor, sessionId: session.id });
          locks.setFlow(id, mapId, flow);
        }
        return answer(flow, lock.revision, already);
        } finally {
          goInFlight.delete(goKey);
          releaseGo();
        }
      };

      if (parts[3] === 'maps' && parts[5] === 'approve' && parts.length === 6 && req.method === 'POST') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (!(team.some((member) => member.id === actor)))
          return send(res, 404, { error: 'comment_forbidden' });
        const existing = locks.get(id, mapId);
        if (existing) return send(res, 409, { error: 'map_locked', errors: [`this epic map is already locked at revision ${existing.revision}`], lock: existing });
        const current = revisions.current(id, mapId, catalog.data);
        const input = (await jsonBody(req)) as { revision?: number; start?: unknown };
        const revision = Number(input.revision ?? current.revision);
        if (!Number.isInteger(revision) || revision < 1)
          return send(res, 400, { error: 'approval_invalid', errors: ['revision must be a positive integer'] });
        if (revision !== current.revision)
          return send(res, 409, { error: 'approval_invalid', errors: ['approve the current stored revision the team agreed on'] });
        const strange = strangeRepo(product, current.data);
        if (strange) return send(res, 409, { error: 'map_repo_not_yours', errors: [`The map names the repo ${strange}, which is not one of this product's, so it cannot be approved. Tell Archie on the map's page which repo it is, and he corrects it.`] });
        const authority = holdsDecisionAuthority(team, actor, config.approval_rule.roles);
        const decision = classifyApproval(
          { memberId: actor, role: authority.role ?? undefined, version: revision },
          team,
          { roles: config.approval_rule.roles },
          current.revision,
        );
        if (!authority.allowed || !decision.counts) {
          throw new LockError('approval_refused', [authority.reason || decision.reason]);
        }
        // docs/flow-handoff.md: approval locks the map. Flo starts only when the owner tells Flo to go.
        const flow: FlowRunRecord = {
          runId: '',
          state: 'queued',
          progress: 'The map is approved and locked. Tell Flo to go to start Flo.',
          startedBy: actor,
        };
        revisions.keep(id);
        const lock = locks.lock({
          productId: id,
          mapId,
          revision,
          contentHash: hashContent(current.data),
          approvedBy: actor,
          ...(ai ? { throughAi: ai.name } : {}),
          role: authority.role ?? '',
          lockedAt: new Date().toISOString(),
          flow,
        });
        // "Approve and start building": the approval stands on its own, and Flo is told as the go call tells her. When that
        // does not work, the answer says why, and the map's page offers the start.
        let start: Record<string, unknown> | undefined;
        if (input.start === true) {
          try {
            const told = await tellFlo(session, mapId, catalog);
            const flow = told.body.flow as FlowRunRecord | undefined;
            start = { started: told.status < 300, ...told.body, ...(told.status >= 300 && !told.body.errors ? { errors: [flow?.failure ?? flow?.progress ?? 'Flo could not be started.'] } : {}) };
          } catch (err) {
            logError(req, err);
            start = { started: false, errors: ['Flo could not be started. The approval is kept.'] };
          }
        }
        const now = locks.get(id, mapId) ?? lock;
        return send(res, 201, {
          productId: id,
          mapId,
          revision: now.revision,
          locked: true,
          approvedBy: now.approvedBy,
          role: now.role,
          flow: now.flow,
          href: `/ui/products/${id}/maps/${mapId}`,
          ...(start ? { start } : {}),
        });
      }


      // The owner's go (docs/flow-handoff.md): after approval locked the map, the owner tells Flo to go.
      if (parts[3] === 'maps' && parts[5] === 'go' && parts.length === 6 && req.method !== 'POST') {
        // Only POST is the go: a GET from a linked or pasted address must not start Flo.
        res.setHeader('allow', 'POST');
        return send(res, 405, { error: 'method_not_allowed', errors: ['tell Flo to go with the Tell Flo to go button (POST)'] });
      }
      if (parts[3] === 'maps' && parts[5] === 'go' && parts.length === 6 && req.method === 'POST') {
        const actor = session?.principal ?? '';
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const back = `/ui/products/${id}/maps/${mapId}`;
        const wantsPage = String(req.headers['content-type'] ?? '').includes('application/x-www-form-urlencoded');
        const fail = (status: number, error: string, message: string) => wantsPage && !session
          ? html(res, 401, signInPage(back))
          : send(res, status, { error, errors: [message] });
        if (!session) return fail(401, 'unauthorized', 'sign in required');
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (!team.some((member) => member.id === actor))
          return send(res, 404, { error: 'comment_forbidden' });
        const told = await tellFlo(session, mapId, catalog);
        if (wantsPage && told.status < 300) return redirect(res, back);
        return send(res, told.status, told.body);
      }

      // Somebody of the team writes to Flo on the map's page (docs/flow-handoff.md, "Lost wakes"): what waited for the team is settled, and she is started with it.
      if (parts[3] === 'maps' && parts[5] === 'write-to-flo' && parts.length === 6 && req.method === 'POST') {
        const mapId = parts[4] ?? '', back = `/ui/products/${id}/maps/${mapId}`;
        const wantsPage = isForm(req);
        if (!session) return wantsPage ? html(res, 401, signInPage(back)) : send(res, 401, SIGN_IN_FIRST);
        if (!(product.team ?? []).some((member) => member.id === session.principal)) return send(res, 404, { error: 'comment_forbidden' });
        const raw = wantsPage ? new URLSearchParams(await rawBody(req)).get('message') : ((await jsonBody(req)) as { message?: unknown } | null)?.message;
        const message = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
        if (!message || message.length > 2000) return send(res, 400, { error: 'validation_failed', errors: ['message is what you write to Flo, in 1 to 2000 characters'] });
        if (findSecrets(message).length) return send(res, 400, { error: 'secret_rejected', errors: ['The message looks like it holds a secret, so it was not sent. Leave it out.'] });
        const lock = locks.get(id, mapId);
        if (!lock) return send(res, 409, { error: 'map_not_approved', errors: ['approve the map before you write to Flo about its work'] });
        if (!lostWork || !wasTold(lock)) return send(res, 409, { error: 'not_told_to_go', errors: [lostWork ? 'Flo was not told to go on this map yet. Tell her to go first.' : 'Flo does not run in a factory here, so nobody reads it.'] });
        const facts = await mapFacts(id, mapId);
        if (typeof facts === 'string') return send(res, 409, { error: 'map_stands_still', errors: [facts] });
        if (facts && lostWork.standing(facts).state === 'finished') return send(res, 409, { error: 'map_finished', errors: ['Everything on this map is built, so Flo is not started for it any more. Something new is a new map: send its PRD.'] });
        if (!flowHook?.ready()) return send(res, 409, { error: 'flow_cannot_be_started', errors: ['The portal cannot start Flo by itself yet. A fleet admin lets it, once, in fleet setup under "Lost work is picked up by itself".'] });
        lostWork.write({ productId: id, mapId }, session.principal, message);
        // She is started right away where nothing is in the way; else at the next check.
        void lostWork.check().catch((e) => console.log(`Lost work: Flo could not be started for what ${session.principal} wrote (${e instanceof Error ? e.message : String(e)})`));
        return wantsPage ? redirect(res, back) : send(res, 202, { productId: id, mapId, sent: true });
      }

      // The talk with Archie on a draft map's page (docs/archie-intent-map.md, section 12).
      if (parts[3] === 'maps' && parts[5] === 'talk' && parts.length === 6 && (req.method === 'GET' || req.method === 'POST')) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (!archieRunner) return send(res, 409, { error: 'no_factory', errors: ['This portal is not pointed at a factory, so there is no Archie to ask.'] });
        await onPage(refreshMapArchieRevisions(id, mapId, session, req.method === 'GET'), undefined);
        if (req.method === 'GET') return send(res, 200, talkNow(product, mapId));
        const input = (await jsonBody(req)) as { action?: string; message?: unknown };
        const sendKey = `${id}::${mapId}`;
        const releaseSend = await aloneOnMap(sendKey);
        try {
          const no = (status: number, error: string, why: string) => send(res, status, { error, errors: [why], talk: talkNow(product, mapId) });
          const view = talkNow(product, mapId);
          if (input.action !== 'say' && input.action !== 'retry') return no(400, 'validation_failed', 'action must be say or retry');
          if (view.step === 'closed') return no(409, 'map_locked', view.note!);
          if (view.step === 'archie') return no(409, 'revision_in_progress', view.note!);
          const held = archieRevisions.unconfirmed(id, mapId, clockNow());
          if (held && !view.actions.some((a) => a === input.action)) return no(409, 'start_unconfirmed', view.note!);
          const turns = archieRevisions.talk(id, mapId);
          const again = turns.at(-1);
          const said = typeof input.message === 'string' ? input.message.trim() : '';
          if (input.action === 'retry') { if (!mayRetry(again)) return no(409, 'nothing_to_retry', 'Nothing has failed, so there is nothing to try again.'); }
          else if (!said) return no(400, 'message_required', 'Write a message first.');
          else if (said.length > TALK_MESSAGE_LIMIT) return no(400, 'message_too_long', `A message has at most ${TALK_MESSAGE_LIMIT} characters.`);
          else if (findSecrets(said).length) return no(400, 'secret_rejected', 'That looks like it holds a password or key, so it was not kept. Write it without.');
          const current = revisions.current(id, mapId, catalog.data);
          revisions.keep(id);
          const now = new Date(clockNow()).toISOString();
          archieRevisions.leaveHeldUp(id, mapId);
          const { failure: _f, watch: _w, skillsUnread: _s, again: _a, ...before } = input.action === 'retry' ? again! : {
            id: archieRevisions.newId(), productId: id, mapId, sentBy: actor, said, commentIds: [], archieAgentId: archieRunner.archieAgentId, sentAt: now,
          } as unknown as ArchieRevisionRecord;
          // Kept before Archie is asked, so that no message is lost when the portal stops now.
          // A start that is not confirmed stays as it is until the factory says more.
          const asked = held ? again! : archieRevisions.put({ ...before, fromRevision: current.revision, runId: '', state: 'failed', progress: 'Archie has not got this message yet. Press "Try again".', updatedAt: now });
          const started = await archieRunner.startTalk({
            product, id: asked.id, mapId, revision: current.revision, map: current.data, summary: confirmedFor(id, mapId), chat: talkFor(archieRevisions.talk(id, mapId)), authorization: { principal: actor, sessionId: session.id },
          });
          if (held && started.state === 'failed' && !started.runId) return no(whyStatus(started.failure), 'archie_not_started', started.failure ?? started.progress);
          const { agentId, ...run } = started;
          const teamId = (await deps.registry.get(id))?.factoryTeam?.id;
          archieRevisions.put({ ...asked, ...run, archieAgentId: agentId ?? asked.archieAgentId, ...(teamId ? { teamId } : {}) });
          return send(res, 200, talkNow(product, mapId));
        } finally {
          releaseSend();
        }
      }

      if (parts[3] === 'maps' && parts[5] === 'send-to-archie' && parts.length === 6 && req.method === 'POST') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        const team = product.team ?? [];
        const mapId = parts[4] ?? '';
        const catalog = resolveProductMap({ productId: id, mapId, drafts });
        if (!catalog || catalog.map.kind !== 'epic-map') return send(res, 404, { error: 'not_found' });
        if (locks.isLocked(id, mapId))
          return send(res, 409, { error: 'map_locked', errors: ['this epic map is locked'] });
        const open = () => {
          const current = revisions.current(id, mapId, catalog.data);
          return { current, pending: comments.unsent(id, mapId, team, actor, current.revision) };
        };
        const href = `/ui/products/${id}/maps/${mapId}`;

        // With a factory configured, the comments go to Archie in the factory, who revises the map with the
        // intent map skill (docs/archie-intent-map.md, section 6). The portal does not revise the map here.
        if (archieRunner) {
          const none = () => send(res, 400, { error: 'revision_invalid', errors: ['send at least one comment to Archie'] });
          if (!open().pending.length) return none();
          // Two sends that arrive together start Archie once.
          const sendKey = `${id}::${mapId}`;
          const releaseSend = await aloneOnMap(sendKey);
          try {
            await refreshMapArchieRevisions(id, mapId, session);
            const latest = archieRevisions.busy(id, mapId);
            if (latest)
              return send(res, 409, {
                error: 'revision_in_progress',
                errors: [latest.said !== undefined ? 'Archie is answering a message on this map. Send the comments when he has answered.' : `Archie is already revising this map from earlier comments${latest.runId ? ` (run ${latest.runId})` : ''}. Wait for that revision before you send more comments.`],
                archieRevision: publicArchieRevision(latest),
              });
            const held = archieRevisions.unconfirmed(id, mapId, clockNow());
            if (held && held.said !== undefined)
              return send(res, 409, { error: 'start_unconfirmed', errors: ['The factory did not confirm that Archie started on a message about this map, so he may be working on it. Press "Try again" under Talk to Archie, then send the comments.'] });
            // Read now: what was just read from the factory may have made a new revision, and the open comments are on that one.
            if (locks.isLocked(id, mapId)) return send(res, 409, { error: 'map_locked', errors: ['this epic map is locked'] });
            const { current, pending: unsent } = open();
            // "Try again" sends exactly the comments of the start that was not confirmed, so it is the same start.
            const pending = held ? unsent.filter((c) => held.commentIds.includes(c.id)) : unsent;
            if (!pending.length) return none();
            archieRevisions.leaveHeldUp(id, mapId);
            revisions.keep(id);
            const started = await archieRunner.startRevision({
              product,
              mapId,
              revision: current.revision,
              map: current.data,
              comments: pending,
              authorization: { principal: actor, sessionId: session.id },
            });
            const now = new Date().toISOString();
            if (held && started.state === 'failed' && !started.runId)
              return send(res, whyStatus(started.failure), { error: 'archie_not_started', errors: [started.failure ?? started.progress], archieRevision: publicArchieRevision(held), href });
            const record = archieRevisions.put({
              id: held?.id ?? archieRevisions.newId(),
              productId: id,
              mapId,
              fromRevision: current.revision,
              sentBy: held?.sentBy ?? actor,
              commentIds: pending.map((c) => c.id),
              archieAgentId: started.agentId ?? archieRunner.archieAgentId,
              runId: started.runId,
              state: started.state,
              progress: started.progress,
              ...(started.failure ? { failure: started.failure } : {}),
              ...(started.watch ? { watch: started.watch } : {}),
              ...(started.skillsUnread ? { skillsUnread: true as const } : {}),
              ...(started.intentMap ? { intentMap: started.intentMap } : {}),
              sentAt: held?.sentAt ?? now,
              updatedAt: now,
            });
            return send(res, record.state === 'failed' ? whyStatus(record.failure) : 202, {
              productId: id,
              mapId,
              revision: current.revision,
              runner: 'factory',
              archieRevision: publicArchieRevision(record),
              ...(record.state === 'failed' ? { error: 'archie_not_started', errors: [record.failure ?? record.progress] } : {}),
              href,
            });
          } finally {
            releaseSend();
          }
        }

        // No factory configured: the local stand-in revises the map itself, for development and tests.
        const { current, pending } = open();
        const revised = reviseEpicMapFromComments(current.data, pending);
        const published = revisions.publish({
          productId: id,
          mapId,
          data: revised.data,
          summary: ['Local stand-in: no factory is configured, so the portal revised this map itself.', ...revised.summary],
          publishedBy: 'local-stand-in',
        });
        comments.markSent(id, mapId, current.revision);
        return send(res, 201, {
          productId: id,
          mapId,
          revision: published.revision,
          summary: published.summary,
          runner: 'local-stand-in',
          href,
        });
      }

      // Team and config changes: the product owner on this product's team. The recorded owner (the signed-in
      // person who registered it) may change them only while no product owner is on the team.
      const mayManageTeam = (who: string): boolean => managesTeam(product, who);
      if (req.method === 'GET' && parts[3] === 'team' && parts.length === 4)
        return send(res, 200, { productId: id, team: product.team });
      if (req.method === 'POST' && parts[3] === 'team' && parts.length === 4) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const wrong = await changeMember(session, product, recordOf(await body(req)));
        if (wrong) return send(res, wrong.status, { error: 'team_not_changed', errors: [wrong.message] });
        return send(res, 200, { productId: id, team: (await deps.registry.get(id))?.team ?? [] });
      }
      if (req.method === 'PUT' && parts[3] === 'team' && parts.length === 4) {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!mayManageTeam(session.principal))
          return send(res, 403, { error: 'forbidden', errors: ['only the product owner or the recorded owner of this product may change the team'] });
        const bodyTeam = (await body(req)) as { team?: TeamMember[] };
        const unknown = await unknownMembers(bodyTeam.team, session.principal);
        if (unknown) return send(res, 400, { error: 'team_not_factory_identity', errors: [unknown] });
        const by = session.principal;
        const updated = await productLock.run(id, async () => {
          // Read again inside the lock: who may change the team may have changed a moment ago.
          const now = await deps.registry.get(id) ?? product;
          if (!managesTeam(now, by)) return { status: 403, message: 'only the product owner or the recorded owner of this product may change the team' };
          return (validateTeam(bodyTeam.team).length ? null : whyNotTeam(now, bodyTeam.team ?? [])) ?? await deps.registry.setTeam(id, bodyTeam.team ?? []);
        });
        if ('status' in updated) return send(res, updated.status, { error: updated.status === 403 ? 'forbidden' : 'team_not_changed', errors: [updated.message] });
        await productTeams?.sync({ sessionId: session.id }, id);
        return send(res, 200, { productId: id, team: updated.team });
      }

      if (parts[3] === 'items') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        // Only a signed-in member of the product's team reads or changes its grooming items and the approvals recorded
        // on them (docs/guided-setup.md, "Only the product team reads and changes a product's grooming items and recorded
        // approvals"). Anyone else gets the same 404 as a product they cannot open, and nothing changes.
        if (!actorOnTeam(session.principal, product.team ?? []))
          return send(res, 404, { error: 'product_not_found' });
        const team = product.team ?? [];
        const roles = config.approval_rule.roles;
        // An epic or a map from the product's grooming record is compared with what that record holds.
        try { grooming.peek(id); } catch { /* a grooming record that cannot be read has its own answer on its own addresses */ }
        // With `content` (a story or an epic in markdown, or an epic map in YAML), approvals stay with that content.
        const putItem = (item: string, input: { version?: number; content?: unknown }) => {
          let content: { contentHash: string } | undefined;
          if (input.content !== undefined) {
            if (typeof input.content !== 'string') throw new ApprovalError('item_invalid', ['content must be the text of a story, an epic or an epic map']);
            assertNoSecrets({ content: input.content });
            try { content = { contentHash: hashDocument(input.content) }; } catch (err) { throw new ApprovalError('item_invalid', [`content: ${(err as Error).message}`]); }
          }
          const version = input.version !== undefined ? Number(input.version) : content ? approvals.versionFor(id, item, content) : 1;
          return approvals.putItem(id, item, version, content);
        };
        if (req.method === 'POST' && parts.length === 4) {
          const input = (await body(req)) as { id?: string; version?: number; content?: unknown };
          return send(res, 201, await changeApprovals(id, () => putItem(String(input.id ?? ''), input)));
        }
        const itemId = parts[4] ?? '';
        if (!itemId) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET' && parts.length === 5) {
          const item = approvals.getItem(id, itemId);
          if (!item) return send(res, 404, { error: 'item_not_found' });
          return send(res, 200, item);
        }
        if (req.method === 'PUT' && parts.length === 5) {
          const input = (await body(req)) as { version?: number; content?: unknown };
          if (input.version === undefined && input.content === undefined) throw new ApprovalError('item_invalid', ['version or content is required']);
          return send(res, 200, await changeApprovals(id, () => putItem(itemId, input)));
        }
        if (parts[5] === 'approvals' && parts.length === 6) {
          if (req.method === 'POST') {
            const input = (await body(req)) as ApprovalInput;
            // The approver is the signed-in person. A memberId in the body is ignored.
            const rec = await changeApprovals(id, (now) => approvals.record(id, itemId, {
              memberId: session.principal,
              role: input.role,
              version: Number(input.version),
              ...(typeof input.contentHash === 'string' ? { contentHash: input.contentHash } : {}),
            }, now.team, now.approval_rule.roles));
            return send(res, 201, rec);
          }
          if (req.method === 'GET') {
            const item = approvals.getItem(id, itemId);
            if (!item) return send(res, 404, { error: 'item_not_found' });
            const list = approvals.list(id, itemId, team, roles);
            return send(res, 200, {
              productId: id,
              itemId,
              version: item.version,
              approval_rule: { roles },
              approvals: list,
              counting: list.filter((a) => a.decision.counts),
            });
          }
        }
      }

      if (parts[3] === 'grooming') {
        // Grooming reads and writes need a signed-in session. The actor is the signed-in person.
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        const actor = session.principal;
        // Only a signed-in member of the product's team proposes, approves an epic or breaks down an epic for it
        // (docs/guided-setup.md, "Only the product team proposes, approves and breaks down a product's grooming").
        // Anyone else gets the same 404 as on the item routes, before the body is read, and nothing changes.
        const groomingWrite =
          req.method === 'POST' &&
          ((parts[4] === 'propose' && parts.length === 5) ||
            (parts[4] === 'epics' && (parts[6] === 'approve' || parts[6] === 'breakdown') && parts.length === 7));
        if (groomingWrite && !actorOnTeam(actor, product.team ?? []))
          return send(res, 404, { error: 'product_not_found' });
        if (req.method === 'POST' && parts[4] === 'propose' && parts.length === 5) {
          const input = (await body(req)) as { prd?: string; start_number?: number };
          const record = await changeApprovals(id, (now) => grooming.propose({
            productId: id,
            prd: String(input.prd ?? ''),
            ...now,
            start_number: input.start_number,
          }));
          return send(res, 201, {
            productId: id,
            status: record.proposal.status,
            packet: record.proposal.packet,
            epics: record.proposal.epics.map((e) => e.number),
          });
        }
        if (req.method === 'GET' && parts.length === 4) {
          // Only a signed-in member of the product's current team reads its grooming
          // (docs/guided-setup.md, "Only the product's current team reads a product's grooming").
          // grooming.view checks the team kept in the record when it was proposed, so the current team is checked here.
          if (!actorOnTeam(actor, product.team ?? []))
            return send(res, 404, { error: 'grooming_not_found' });
          try {
            const record = grooming.peek(id);
            if (!record) return send(res, 404, { error: 'grooming_not_found' });
            return send(res, 200, {
              productId: id,
              status: record.proposal.status,
              packet: record.proposal.packet,
              epics: record.proposal.epics.map((e) => ({
                number: e.number,
                title: e.title,
                version: approvals.getItem(id, epicItemId(e.number))?.version ?? null,
                map_version: approvals.getItem(id, mapItemId(e.number))?.version ?? null,
              })),
              breakdowns: record.breakdowns,
            });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'grooming_forbidden' || code === 'grooming_not_found')
              return send(res, 404, { error: 'grooming_not_found' });
            throw err;
          }
        }
        if (req.method === 'POST' && parts[4] === 'epics' && parts[6] === 'approve' && parts.length === 7) {
          const epicNumber = Number(parts[5]);
          const input = (await body(req)) as { actor?: string; role?: string; epic_version?: number; map_version?: number };
          // The approver is the signed-in person; an actor named in the body is ignored.
          // Which approvals count is decided from the product's current team and approval rule
          // (docs/guided-setup.md, "Grooming epic approvals and breakdowns use the product's current team and approval rule").
          const result = await changeApprovals(id, (now) => grooming.approveEpic({
            productId: id,
            epicNumber,
            actor,
            role: input.role,
            shown: {
              ...(input.epic_version !== undefined ? { epic: Number(input.epic_version) } : {}),
              ...(input.map_version !== undefined ? { map: Number(input.map_version) } : {}),
            },
            current: now,
          }));
          return send(res, 201, result);
        }
        if (req.method === 'POST' && parts[4] === 'epics' && parts[6] === 'breakdown' && parts.length === 7) {
          const epicNumber = Number(parts[5]);
          try {
            const breakdown = await changeApprovals(id, (now) => grooming.breakdown(id, epicNumber, now));
            return send(res, 200, { ...breakdown, text: formatBreakdown(breakdown) });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'epic_unapproved') return send(res, 409, errorBody(err));
            throw err;
          }
        }
      }

      if (req.method === 'GET' && parts[3] === 'map-approvals') {
        const mapId = parts[4] ?? '';
        const found = resolveProductMap({ productId: id, mapId, drafts });
        const lock = locks.get(id, mapId);
        if (!lock && found?.map.kind !== 'epic-map') return send(res, 404, { error: 'map_not_found' });
        // Archie's stories tool reads this: a new product that deploys needs more from its first story (process/definition-of-done.md).
        const newDeploy = product.kind === 'new' && config.deploy.enabled;
        return send(res, 200, { ...mapApproval(id, mapId, lock, revisions.stored(id, mapId), found?.data), ...(newDeploy ? { newDeploy } : {}) });
      }
      // What Flo's tool found to be the next step, so that the portal knows when a person has to decide.
      if (req.method === 'POST' && parts[3] === 'map-steps' && parts.length === 5) {
        const mapId = parts[4] ?? '';
        const lock = locks.get(id, mapId);
        if (!lock) return send(res, 404, { error: 'map_not_approved' });
        const said = (await body(req)) as { step?: unknown; do?: unknown; why?: unknown; waits?: unknown; did?: unknown; on?: unknown; acted?: unknown } | null;
        const run = caller?.kind === 'agent' ? caller.run : undefined;
        const turn = `${id}::${mapId}`;
        // No step has a name like these, so a portal from before the turns refuses them, and Flo's tool then does without.
        if (said?.step === 'turn:start') return send(res, 200, flowTurns.take(turn, run, clockNow(), lock.flow.goAt));
        if (said?.step === 'turn:end') {
          flowTurns.end(turn, run, clockNow());
          return send(res, 200, { turn: false });
        }
        if (typeof said?.step !== 'string' || !/^[a-z_-]{1,60}$/.test(said.step) || typeof said.do !== 'string' || !/^[a-z_]{1,20}$/.test(said.do) || typeof said.why !== 'string') {
          return send(res, 400, { error: 'step_invalid', errors: ['step, do and why say which step was found'] });
        }
        // Flo's tool could not read GitHub (GITHUB_DOWN in flow_next.py): no step was found, and whom she waits for stays as it is.
        if (said.step === 'github_down') {
          lostWork?.held({ productId: id, mapId });
          return send(res, 200, { recorded: Boolean(lostWork) });
        }
        flowTurns.found(turn, run, { step: said.step, do: said.do, waits: waitsIn(said.waits) }, clockNow(), lock.flow.goAt);
        lostWork?.note({ productId: id, mapId }, { step: said.step, do: said.do, why: keptText(said.why.replace(/\s+/g, ' ').trim(), 600, 'What Flo said'),
          ...(typeof said.did === 'string' && said.did.trim() ? { did: keptText(said.did.replace(/\s+/g, ' ').trim(), 200, 'What Flo did') } : {}),
          ...(typeof said.acted === 'string' && Date.parse(said.acted) ? { acted: said.acted } : {}),
          ...(typeof said.on === 'string' && /^[\w.-]{1,100}\/[\w.-]{1,100}#\d{1,9}$/.test(said.on) ? { on: said.on } : {}) });
        // The factory signs which run is calling: this one is about to end, which a portal without a token cannot read.
        if (caller?.kind === 'agent' && caller.run === lock.flow.runId && isUnfinished(lock.flow.state)) {
          const now = new Date(clockNow()).toISOString();
          locks.setFlow(id, mapId, { ...lock.flow, watch: { ...(lock.flow.watch ?? { since: now }), stepAt: now } });
        }
        return send(res, 200, { recorded: Boolean(lostWork) });
      }
      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        if (!session) return send(res, 401, SIGN_IN_FIRST);
        if (!mayManageTeam(session.principal))
          return send(res, 403, { error: 'forbidden', errors: ['only the product owner or the recorded owner of this product may change the product config'] });
        const v = await deps.configs.put(id, (await body(req)) as ConfigOverrides, session.principal);
        await thanosSwitches.write(id);
        const notices = await thanosSwitches.copyToJobs(id);
        return send(res, 200, { productId: id, version: v.version, ...(notices.length ? { notices } : {}) });
      }
      if (parts[3] === 'stories') {
        const answer = await answerStories(stories, runCosts, { method: req.method ?? '', path: parts.slice(4), product, config, body: async () => { const said = await body(req); if (agent) await heard(id, storiesIn(said)); return said; }, progress: { store: demoRecords, maps: () => approvedMaps(id) }, ...(factoryCosts?.on ? { ranFor: async (run: string, story: string) => { await sayRanFor(id, run, { story }); } } : {}) });
        return send(res, answer.status, answer.body);
      }
      if (req.method === 'POST' && parts[3] === 'review-rounds') {
        const payload = (await body(req)) as { bytes?: number; lines?: number; files?: string[]; round?: number };
        const history = rounds.history(id);
        const record = await startReviewRound(
          resolver,
          id,
          { bytes: payload.bytes ?? 4_000, lines: payload.lines, files: payload.files },
          payload.round ?? history.length + 1,
        );
        rounds.add(id, record);
        return send(res, 201, record);
      }
      if (req.method === 'GET' && parts[3] === 'review-rounds')
        return send(res, 200, rounds.history(id));
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional, uxDesignerEnabled(config)), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, (await validateRepos(inspectorFor(req, setupDeadline), identitiesFor(config.agents.optional, uxDesignerEnabled(config)), product.repos)).map((c) => {
          const last = product.repoSetups?.findLast((x) => x.apps.length && sameRepo(x.repo, c.repo))?.apps;
          return forTeam(c, (who) => ['added', 'already'].includes(last?.find((x) => x.name === appName(who))?.result ?? ''));
        }));
      if (req.method === 'POST' && parts[3] === 'ready' && parts.length === 4) {
        const input = (await body(req)) as { stories?: unknown };
        if (agent) await heard(id, storiesIn(input));
        try { grooming.peek(id); } catch { /* as for items */ }
        const results = checkReady(input.stories, { productId: id, config, team: product.team ?? [] }, {
          approvals, reviews: epicReviews,
          lockedMaps: () => approvedMaps(id),
          tieEpic: (mapId, epic) => locks.tieEpic(id, mapId, epic),
        });
        return send(res, 200, {
          productId: id,
          ready: results.every((r) => r.ready),
          verified: results.every((r) => r.unverified.length === 0),
          stories: results,
        });
      }
      // Rev's review of an epic, recorded by Rev itself; the Ready check reads it from here.
      if (parts[3] === 'epic-reviews' && parts.length === 5) {
        const epicNumber = /^[1-9]\d{0,8}$/.test(parts[4] ?? '') ? Number(parts[4]) : NaN;
        if (req.method === 'GET') {
          const review = Number.isNaN(epicNumber) ? null : epicReviews.get(id, epicNumber);
          return review ? send(res, 200, { productId: id, epic: epicNumber, ...review }) : send(res, 404, { error: 'epic_review_not_found' });
        }
        if (req.method === 'PUT') {
          return send(res, 200, { productId: id, epic: epicNumber, ...epicReviews.put(id, epicNumber, (await body(req)) as Record<string, unknown>) });
        }
      }
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof AccessLayerError) return send(res, err.status, errorBody(err));
      if (err instanceof ThanosSwitchNotWrittenError) return send(res, 500, { error: err.code, errors: err.errors });
      if (err instanceof NotOnTeamError) return send(res, 404, { error: 'product_not_found' });
      if (err instanceof RequestBodyError) return send(res, 400, { error: 'invalid_json', errors: [err.message] });
      if (err instanceof RequestBodyNotObjectError) return send(res, 400, { error: 'body_not_object', errors: [err.message] });
      if (err instanceof RequestBodyTooDeepError) return send(res, 400, { error: 'body_too_deep', errors: [err.message] });
      if (err instanceof PrdFileError) return send(res, err.status, { error: err.code, errors: err.errors, ...(err.retryAfter ? { retryAfterSeconds: err.retryAfter } : {}) }, retryHeader(err));
      if (err instanceof RequestBodyTooLargeError) return send(res, 413, { error: 'body_too_large', errors: [err.message] });
      const dataFolder = dataFolderError(err);
      if (dataFolder) { logError(req, err); return send(res, 500, dataFolder); }
      const code = (err as { code?: string }).code;
      if (code === 'lookup_unavailable') return send(res, 503, errorBody(err));
      if (code === 'item_version_conflict' || code === 'small_work_full') return send(res, 409, errorBody(err));
      if (code === 'request_not_found' || code === 'repo_not_registered') return send(res, 404, errorBody(err));
      const status =
        code === 'product_not_found' || code === 'cost_not_found' || code === 'item_not_found' || code === 'grooming_not_found' || code === 'approval_refused' ? 403
        : code === 'grooming_forbidden' || code === 'draft_not_found' || code === 'map_not_found' || code === 'comment_forbidden' || code === 'comment_not_found' ? 404
        : code && /billing_not_approved|billing_withdrawn|product_not_active|billing_forbidden|epic_unapproved|map_locked/.test(code) ? 409
        : code && /invalid|rejected|required|module_off|forbidden|unpriced|unavailable|missing/.test(code) ? 400
        : 500;
      if (status === 500) logError(req, err);
      // A parser's message quotes what it read, which may be a file of the data folder.
      if (err instanceof SyntaxError) return send(res, 500, { error: 'error', errors: ['the portal read something it could not understand. The portal\'s log says where, under this request\'s id.'] });
      send(res, status, errorBody(err));
    }
  };
  const served = withBasePath(handle, basePath);
  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
    basePaths.set(res, basePath);
    const id = randomUUID();
    requestIds.set(req, id);
    res.setHeader('x-request-id', id);
    if (deps.log) {
      const started = performance.now();
      res.once('close', () => {
        const route = routes.get(req) ?? '';
        if (route === '/healthz' || route === '/readyz') return;
        deps.log?.({ event: 'request', id, method: req.method ?? '', route, status: res.writableFinished ? res.statusCode : 0, ms: Math.round(performance.now() - started) });
      });
    }
    return served(req, res);
  });
  if (deps.runChecks && factoryUrl) {
    const checks = new RunReconciler({
      runs: trackedRuns,
      ...(factoryCosts ? { costs: () => factoryCosts.check() } : {}),
      ...(again ? { archie: archieAgain } : {}),
      prds: sendWaitingPrds,
      ...(productTeams ? { teams: () => productTeams.goOn() } : {}),
      ...(lostWork ? { lostWork: () => lostWork.check() } : {}),
      ...(flowHook ? { sdlcPulls: lookAtSdlcPulls } : {}),
      ...(deps.runChecks.clock ? { clock: deps.runChecks.clock } : {}),
      canRead: () => Boolean(deps.runChecks!.serviceToken()),
      saveNoted: async () => {
        // Each on its own, so that one that fails does not keep the others from being stored.
        const done = await Promise.allSettled([deps.registry, locks, archieRuns, archieRevisions, ideaChats, intake].map(async (store) => store.saveNoted()));
        const failed = done.find((d) => d.status === 'rejected');
        if (failed) throw failed.reason;
      },
      intervalMs: deps.runChecks.intervalMs,
      limits: deps.runChecks.limits,
      ...(deps.runChecks.onAlert ? { onAlert: deps.runChecks.onAlert } : {}),
    });
    server.on('listening', () => checks.start());
    server.on('close', () => { void checks.stop(); });
  }
  return server;
}

/** Inspector used when no adapter is configured: everything reports not installed. */
/**
 * Decodes one path segment. A segment that is not valid percent-encoding cannot name anything the portal knows, so it is
 * kept as written and the route gives its usual answer for an unknown id, not a server error
 * (docs/guided-setup.md, "A cookie or path segment with malformed percent-encoding gets a normal answer, not a server error").
 */
function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export const unconfiguredInspector: InstallationInspector = {
  installation: async () => ({ installed: false }),
  probe: async () => ({ ok: false, reason: 'no access adapter configured' }),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // On a factory-hosted portal, fill the PORTAL_* settings from the factory's add-on variables (ADDON_BASE_PATH,
  // FACTORY_PUBLIC_URL, FACTORY_URL, ADDON_DATA_DIR). A value already set is kept.
  applyAddonEnv(process.env);
  const port = Number(process.env.PORTAL_PORT ?? 8787);
  const fleet = await startFleet(await readFleetConfig());
  const dataDir = process.env.PORTAL_DATA_DIR ?? '.portal-data';
  const intentMapUpdater = new IntentMapUpdater();
  // Typed names prove nothing, so with the development sign-in on only this machine can reach the portal.
  const devTypedLogin = devTypedLoginFromEnv();
  const host = devTypedLogin ? '127.0.0.1' : undefined;
  removeLeftoverTemporaryFiles(dataDir);
  let stopping = false;
  // People stay signed in, and their AIs let in, when the portal starts again.
  const keep = new SignInFolder(`${dataDir}/sign-ins`, process.env.PORTAL_FACTORY_URL?.trim());
  let sessions!: MemorySessionStore;
  const server = createPortal({
    aiAccess: new AiAccessDesk({ keep }),
    log: writeLog,
    fairUse: (() => {
      try {
        return fairUseFromEnv();
      } catch (err) {
        if (!(err instanceof FairUseSettingsError)) throw err;
        console.error(`The portal did not start: ${err.message}.`);
        process.exit(1);
      }
    })(),
    ready: async () => {
      if (stopping) return false;
      try {
        await mkdir(dataDir, { recursive: true });
        await access(dataDir, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
    basePath: process.env.PORTAL_BASE_PATH,
    registry: (() => {
      try {
        return new FileProductRegistry(dataDir);
      } catch (err) {
        if (err instanceof RegistryFileError) {
          console.error(err.message);
          process.exit(1);
        }
        throw err;
      }
    })(),
    configs: new FileConfigStore(dataDir),
    comments: new MapCommentStore({ dataDir }),
    revisions: new MapRevisionStore({ dataDir }),
    locks: new MapLockStore({ dataDir }),
    mapProgress: new MapProgressStore({ dataDir }),
    intake: new ArchieIntakeStore({ dataDir }),
    drafts: new ProductDraftStore(dataDir),
    archieRuns: new ArchieRunStore({ dataDir }),
    intentMapUpdater,
    archieRevisions: new ArchieRevisionStore({ dataDir }),
    ideaChats: new IdeaChatStore({ dataDir }),
    repoOwnership: new RepoOwnership({ dataDir }),
    startAttempts: new StartAttempts({ dataDir }),
    runChecks: reconcilerSettings(process.env),
    lostWorkDir: dataDir,
    // Grooming records, items and recorded approvals are kept in the data folder, so a restart keeps them
    // (docs/guided-setup.md, "Grooming records and recorded approvals survive a portal restart").
    ...(() => {
      try {
        const approvals = new FileApprovalStore(dataDir, { lockWaitMs: 0 });
        return { approvals, grooming: new GroomingWorkspace({ approvals, dataDir }) };
      } catch (err) {
        // An approvals.json the portal cannot read: stop with a plain message, and leave the file unchanged,
        // the same way a products.json that cannot be read does.
        if (err instanceof ApprovalsFileError) {
          console.error(err.message);
          process.exit(1);
        }
        throw err;
      }
    })(),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
    modules: (process.env.PORTAL_MODULES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    // Deploy freezes, small-work requests and review rounds are kept in the data folder, so a restart keeps them
    // (docs/guided-setup.md, "Deploy freezes, small-work requests and review rounds survive a portal restart").
    ...(() => {
      try {
        return {
          smallWork: new FileSmallWorkStore(dataDir),
          productStartState: new FileProductStartState(dataDir),
          reviewRounds: new FileReviewRoundStore(dataDir),
          stories: new FileStoryBoard(dataDir),
          runCosts: new FileRunCostStore(dataDir),
          factoryCosts: { agents: costAgentsFrom(process.env), dir: dataDir },
          epicReviews: new EpicReviewStore(dataDir),
          // The cost module's own records, only when it is listed.
          ...(() => {
            const cost = fleet.modules.get('cost') as { FileBillingStore: new (dir: string) => BillingStoreLike; FileEstimateStore: new (dir: string) => EstimateStoreLike } | undefined;
            return cost ? { billing: new cost.FileBillingStore(dataDir), estimates: new cost.FileEstimateStore(dataDir) } : {};
          })(),
        };
      } catch (err) {
        // A kept file the portal cannot read: stop with a plain message, and leave the file unchanged.
        if (err instanceof KeptFileError) {
          console.error(err.message);
          process.exit(1);
        }
        throw err;
      }
    })(),
    fallbackProductId: process.env.PORTAL_FALLBACK_PRODUCT_ID ?? DEFAULT_FALLBACK_PRODUCT_ID,
    fleet,
    repoCreator: unconfiguredRepoCreator,
    firstCommit: unconfiguredFirstCommitWriter,
    visibility: unconfiguredRepoVisibility,
    // No override: Flo's run for a brand-new product uses the fleet configuration saved in the chat (#103).
    sessions: (() => {
      try {
        return sessions = new MemorySessionStore({ ...sessionLimitsFromEnv(), keep });
      } catch (err) {
        if (!(err instanceof SessionSettingsError)) throw err;
        console.error(`The portal did not start: ${err.message}.`);
        process.exit(1);
      }
    })(),
    agentAssertions: (() => {
      try {
        const known = agentAssertionsFromEnv();
        if (known && (process.env.PORTAL_AGENT_TOKENS?.trim() || process.env.PORTAL_AGENT_TOKENS_FILE?.trim())) {
          console.error('PORTAL_AGENT_TOKENS is not used on a factory: the factory says which agent is calling. Remove the setting.');
        }
        return known;
      } catch (err) {
        if (!(err instanceof AgentAssertionSettingsError)) throw err;
        console.error(`The portal did not start: ${err.message}.`);
        process.exit(1);
      }
    })(),
    agentCredentials: (() => {
      try {
        // On a factory these are not read at all.
        return process.env.ADDON_NAME?.trim() ? new AgentCredentials() : agentCredentialsFromEnv();
      } catch (err) {
        if (!(err instanceof AgentCredentialError)) throw err;
        console.error(`The portal did not start: ${err.message}.`);
        process.exit(1);
      }
    })(),
    factorySignIn: factorySignInFromEnv(),
    devTypedLogin,
    settings: new MemoryFleetSettingsStore(),
    adminSettings: new FileAdminSettingsStore(dataDir),
    knownPeople: new FileKnownPeopleStore(dataDir),
    aiRecords: new AiRecords({ dataDir }),
    knownFleet: new KnownFleetStore(dataDir),
    // Local development (no factory): every signed-in person is a fleet admin. Pointed at a factory: a fleet admin
    // is a factory admin, or a person named in PORTAL_FLEET_ADMINS (docs/guided-setup.md, "Fleet admin check").
    ...(process.env.PORTAL_FACTORY_URL?.trim() ? {} : { isAdmin: () => true }),
    roleAgents: (() => {
      const costNsLoaded = fleet.modules.get('cost');
      const parse = costNsLoaded && typeof costNsLoaded.parseRoleAgents === 'function'
        ? costNsLoaded.parseRoleAgents as (raw: unknown) => unknown
        : null;
      return parse ? parse(process.env.PORTAL_ROLE_AGENTS ? JSON.parse(process.env.PORTAL_ROLE_AGENTS) : roleAgentsFrom(process.env)) ?? undefined : undefined;
    })(),
  });
  // As process 1 in a container, node does nothing on SIGTERM unless told to. Requests in progress are finished, new
  // connections are refused, and whatever is still open after ten seconds is closed.
  const stop = () => {
    if (stopping) return;
    stopping = true;
    writeLog({ event: 'stopping' });
    server.close(() => { void sessions.settled().then(() => process.exit(0)); });
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.listen({ port, ...(host ? { host } : {}) }, () => {
    console.log(`portal stub on http://localhost:${port}`);
    // The running portal keeps Intent Map at the latest BeerCanLabs/intent-map main on its own: a check now and
    // every PORTAL_INTENT_MAP_CHECK_MINUTES (default 5), with no command run by anyone.
    if ((process.env.PORTAL_FACTORY_URL ?? '').trim()) intentMapUpdater.start();
  });
}
