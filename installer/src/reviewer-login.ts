// Who Flo counts as the reviewer at the merge gate: FLEET_REVIEWER_LOGIN on Flo's agent, or review.reviewer_login
// in a repo's sdlc.yaml (docs/it/install-path.md, "The reviewer's GitHub login"). The installer only passes on a
// login it is given; it never works one out.

export const REVIEWER_LOGIN_ENV = 'FLEET_REVIEWER_LOGIN';

/** A GitHub user login, or an app's bot login such as acme-rev[bot]. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/;

export function reviewerLoginIssue(login: string): string | undefined {
  return LOGIN.test(login) ? undefined : `"${login}" is not a GitHub login (for an app, <app slug>[bot])`;
}

export function reviewerLoginMissing(floId: string): string {
  return `${REVIEWER_LOGIN_ENV} is not set on ${floId}: Flo holds merges in any repo whose sdlc.yaml has no review.reviewer_login `
    + `(the installer cannot read it). Set it with factory fleet upgrade --reviewer-login <Rev's GitHub App login, such as acme-rev[bot]>.`;
}

export function renderReviewerLogin(floId: string, login: string | undefined): string {
  return login ? `Reviewer login: ${login} (${REVIEWER_LOGIN_ENV} on ${floId}).\n` : `Reviewer login: ${reviewerLoginMissing(floId)}\n`;
}
