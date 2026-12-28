// Access layer interface. Implementations mint short-lived installation tokens; this layer never holds a credential.

export type FleetIdentity = 'flow' | 'cody' | 'rev' | 'archie' | 'uxDesigner' | (string & {});

export type GitHubPermissionLevel = 'read' | 'write';
export type GitHubPermissions = Partial<Record<
  | 'contents' | 'pull_requests' | 'issues' | 'checks' | 'statuses' | 'metadata'
  | 'organization_projects' | 'actions' | 'administration' | 'workflows',
  GitHubPermissionLevel
>>;

export interface ScopedToken {
  /** Short-lived installation token. Hold in memory only; never write, log, return to a model or store. */
  token: string;
  expiresAt: string;          // ISO 8601
  repos: string[];            // exactly the repos granted
  permissions: GitHubPermissions;
}

/** Org-wide installation token used to create a repo that does not exist yet. Same hold-in-memory rule. */
export interface OrgScopedToken {
  token: string;
  expiresAt: string;
  org: string;
  permissions: GitHubPermissions;
}

export type AccessError =
  | { code: 'repo_not_registered'; repo: string }
  | { code: 'identity_unknown'; identity: string }
  | { code: 'permission_exceeds_grant'; permission: string }
  | { code: 'secret_store_unavailable' }
  | { code: 'installation_not_found'; org: string };

export interface TokenBroker {
  tokenFor(identity: FleetIdentity, repos: string[], permissions: GitHubPermissions): Promise<ScopedToken>;
  /**
   * Installation token for org-level actions (creating a repo). The repo is not registered yet, so this
   * does not go through `tokenFor`. The token is installation-wide for that org and never a pasted key.
   */
  tokenForOrg(identity: FleetIdentity, org: string, permissions: GitHubPermissions): Promise<OrgScopedToken>;
}

export type RepoVisibility = 'private' | 'internal' | 'public';

export interface CreateOrgRepoInput {
  org: string;
  name: string;
  visibility: RepoVisibility;
  description?: string;
  /** Optional template repo `owner/name`. Empty: create a blank repo. */
  template?: string;
}

export interface CreatedRepo {
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
  private: boolean;
  /** GraphQL node id, used to link a project board to the repo. */
  nodeId: string;
}

/** Creates a repo in an org through an app installation token. Callers never see the token. */
export interface RepoCreator {
  createOrgRepo(identity: FleetIdentity, input: CreateOrgRepoInput): Promise<CreatedRepo>;
}

export interface CreateLinkedBoardInput {
  org: string;
  repo: string;
  repoNodeId: string;
  title: string;
  columns?: string[];
  /** Optional `org/projects/N` board to copy instead of building columns. */
  templateProject?: string;
}

export interface CreatedBoard {
  /** `org/projects/N` */
  board: string;
  url: string;
  number: number;
  title: string;
  columns: string[];
}

/** Creates a Projects v2 board and links it to the repo that was just created. */
export interface BoardCreator {
  createLinkedBoard(identity: FleetIdentity, input: CreateLinkedBoardInput): Promise<CreatedBoard>;
}

export interface FirstCommitInput {
  repo: string;
  path: string;
  content: string;
  message: string;
  branch?: string;
}

export interface FirstCommit {
  repo: string;
  path: string;
  sha: string;
  branch: string;
}

/** Writes the first commit on a brand-new repo through a repo-scoped installation token. */
export interface FirstCommitWriter {
  writeFirstCommit(identity: FleetIdentity, input: FirstCommitInput): Promise<FirstCommit>;
}

export interface AppVisibility {
  identity: FleetIdentity;
  canSee: boolean;
  reason?: string;
}

/** Records whether an identity's app installation covers the repo. Never returns a token. */
export interface RepoVisibilityChecker {
  canSeeRepo(identity: FleetIdentity, repo: string): Promise<AppVisibility>;
}

/** Reads a named secret at runtime. Implementations must never cache to disk or log values. */
export interface SecretStore {
  get(name: string): Promise<string>;
}

/** Product registry lookup used to refuse tokens for repos no registered product claims. */
export interface ProductRegistry {
  productForRepo(repo: string): Promise<{ productId: string } | null>;
}

/**
 * Settings for one repo, read when an event names that repo.
 * Implementations look up the product that claims the repo and resolve that product's configuration.
 * They must not load a fleet-wide config blob, and adding a repo must not require redeploying agents.
 */
export interface RepoSettings {
  repo: string;
  productId: string;
  configVersion: number;
}

export interface RepoSettingsReader {
  settingsForRepo(repo: string): Promise<RepoSettings | null>;
}
