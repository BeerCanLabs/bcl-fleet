// Who counts as the reviewer: SDLC_REVIEWER_LOGIN on the agent, or review.reviewer_login in a repo's sdlc.yaml.
// Flo needs it for the merge gate and Rev to record an epic review (docs/it/install-path.md, "The reviewer's GitHub login"). The installer only passes on a
// login it is given; it never works one out.

/** The factory takes only names that start with SDLC_ in an agent's policy, and refuses the whole policy for any other. */
export const REVIEWER_LOGIN_ENV = 'SDLC_REVIEWER_LOGIN';

/** A GitHub user login, or an app's bot login such as acme-rev[bot]. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

export function reviewerLoginIssue(login: string): string | undefined {
  return LOGIN.test(login) ? undefined : `"${login}" is not a GitHub login (for an app, <app slug>[bot])`;
}

/** The roles that read it, and what each cannot do without it. */
export const REVIEWER_LOGIN_ROLES: Readonly<Record<string, string>> = {
  flow: 'Flo holds merges',
  rev: 'Rev records no epic review',
};

export function reviewerLoginMissing(role: string, id: string): string {
  return `${REVIEWER_LOGIN_ENV} is not set on ${id}: ${REVIEWER_LOGIN_ROLES[role]} in any repo whose sdlc.yaml has no review.reviewer_login `
    + `(the installer cannot read it). Set it with factory fleet upgrade --reviewer-login <Rev's GitHub App login, such as acme-rev[bot]>.`;
}

export function renderReviewerLogin(role: string, id: string, login: string | undefined): string {
  return login ? `Reviewer login: ${login} (${REVIEWER_LOGIN_ENV} on ${id}).\n` : `Reviewer login: ${reviewerLoginMissing(role, id)}\n`;
}
