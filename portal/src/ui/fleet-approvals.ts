// The page where a fleet admin reads what the fleet's agents would be approved for, and approves exactly that
// (docs/whats-left.md). The same list as GET /portal-api/fleet-approvals.

import { nothingToApprove, notIncludedText, waitText, type ApprovalResult, type Permission } from '../../../installer/src/approvals.ts';
import type { FleetApprovalsView } from '../setup/fleet-approvals.ts';
import { escapeHtml } from './html.ts';
import { shell } from './intake.ts';

export const FLEET_APPROVALS_PAGE = '/ui/setup/approvals';

const e = escapeHtml;
const calls = (list: ReadonlyArray<Pick<Permission, 'method' | 'path' | 'hold'>>, where: (i: number) => string) =>
  `<ul>${list.map((p, i) => `<li><code>${e(p.method)} ${e(p.path)}</code> on ${e(where(i))}${p.hold ? ', and a person approves it each time' : ''}</li>`).join('')}</ul>`;
const count = (n: number) => `${n} permission${n === 1 ? '' : 's'}`;

export function fleetApprovalsPage(o: { company: string; principal: string; view: FleetApprovalsView; said?: { ok: boolean; text: string; results?: readonly ApprovalResult[] } }): string {
  const said = o.said ? `<p class="${o.said.ok ? 'sub' : 'alert'}" role="${o.said.ok ? 'status' : 'alert'}">${e(o.said.text)}</p>${o.said.results?.length
    ? `<ul>${o.said.results.map((r) => `<li>${e(`${r.agent ? `${r.agent}: ` : ''}${r.what}`)}: ${r.status}${r.detail && r.status !== 'approved' ? `. ${e(r.detail)}` : ''}</li>`).join('')}</ul>` : ''}` : '';
  let body: string;
  if ('problem' in o.view) body = `<div class="card"><p>${e(o.view.problem)}</p></div>`;
  else {
    const { list } = o.view;
    const agents = list.agents.map((a) => `<div class="card"><h2>${e(a.name)}</h2>
      ${a.skills.map((s) => `<p>Gets the skill <b>${e(s.id)}@${e(s.version)}</b>${s.replaces ? `, in place of ${e(s.replaces)}` : ''}.</p>${s.permissions.length ? `<details><summary>${count(s.permissions.length)} with it</summary>${calls(s.permissions, (i) => s.permissions[i]!.system)}</details>` : ''}${s.notIncluded.length ? `<p class="meta">${e(notIncludedText(s))}</p>` : ''}`).join('')}
      ${a.permissions.length ? `<details><summary>${count(a.permissions.length)} for the skills it has</summary>${calls(a.permissions, (i) => a.permissions[i]!.system)}</details>` : ''}
      ${a.portal.length ? `<details><summary>${a.portal.length} calls to this portal</summary>${calls(a.portal, () => 'this portal')}</details>` : ''}
      <p class="meta">Its rules allow already: systems ${e(a.systems.join(', ') || 'none')}; helpers ${e(a.helpers.join(', ') || 'none')}; it may wake ${e(a.wakes.join(', ') || 'nobody')}.</p></div>`).join('');
    const waits = list.waits.length ? `<div class="card"><h2>Not on this list</h2><ul>${list.waits.map((w) => `<li>${e(waitText(w))}</li>`).join('')}</ul></div>` : '';
    body = nothingToApprove(list) ? `<div class="card"><p>Nothing to approve.</p></div>${waits}`
      : `<p>This is what fleet ${e(list.fleetVersion)} needs. Approving it takes a factory admin who may set policy and decide on skills. It is approved as ${e(o.principal)}, and each agent starts again with it.</p>${agents}${waits}
        <form method="post" action="${FLEET_APPROVALS_PAGE}"><input type="hidden" name="list" value="${e(list.id)}"><button type="submit">Approve this list</button></form><p class="meta">List ${e(list.id)}</p>`;
  }
  return shell({ title: 'Approve what the agents may do', company: o.company, principal: o.principal, isAdmin: true, body: `<h1>What the agents may do</h1>${said}${body}` });
}
