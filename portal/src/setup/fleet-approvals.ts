// What the fleet's agents are and may do, approved in the portal by the signed-in fleet admin, with that person's own
// rights on the factory (docs/whats-left.md, "Install the fleet: approve what its agents may do"). The same list, and the
// same rules, as `fleet approve` of the installer: installer/src/approvals.ts. A skill is on it only when the factory holds
// the very package this portal's fleet version ships, which installer/artifacts/content-lock.json names.

import { join } from 'node:path';
import { whyStatus } from '../answer-status.ts';
import { agentLine, approveList, nothingToApprove, outcomeHeadline, readApprovals, type ApprovalList, type ApprovalOpts, type ApprovalResult, type Said } from '../../../installer/src/approvals.ts';
import { AWS_THANOS_SKILL, cloudFromFactory, definitionForCloud, GCP_THANOS_SKILL } from '../../../installer/src/cloud.ts';
import { buildDefinition } from '../../../installer/src/definition.ts';
import type { FactoryTransport } from '../../../installer/src/factory.ts';
import { packageHashes } from '../../../installer/src/skill-package.ts';
import { appendRecord } from '../ai-records.ts';
import type { PortalSession } from '../session.ts';
import type { FactoryReadiness } from './factory-readiness.ts';

export type FleetApprovalsView = { problem: string } | { list: ApprovalList };

const LISTS_KEPT = 50;

export interface ApproveAnswer { status: number; body: { message: string; results?: ApprovalResult[]; list?: ApprovalList } }

export class FleetApprovals {
  /** Lists somebody read, by id: only one of these is approved, and the record of an approval can say what was on it. */
  private readonly shown = new Map<string, ApprovalList>();
  private busy = false;
  private readonly o: { factory: Pick<FactoryReadiness, 'request' | 'fleetAgents'>; factoryUrl: string; forget: (sessionId: string) => void; dataDir?: string };
  constructor(o: FleetApprovals['o']) { this.o = o; }

  private transport(session: PortalSession, fresh: boolean): FactoryTransport {
    return {
      request: async (method, path, body) => {
        const a = await this.o.factory.request(session, method as 'GET' | 'POST' | 'PUT', path, body);
        if (!a) throw new Error('the factory did not answer');
        return a;
      },
      ...(fresh ? { forget: () => this.o.forget(session.id) } : {}),
    };
  }

  private async opts(session: PortalSession, fresh: boolean): Promise<{ problem: string } | ApprovalOpts> {
    if (fresh) this.o.forget(session.id);
    const found = await this.o.factory.fleetAgents(session);
    if ('problem' in found) return { problem: found.problem };
    const companies = [...new Set(found.agents.map((a) => (a.id.endsWith(`-${a.role}`) ? a.id.slice(0, -a.role.length - 1) : '')))];
    if (companies.length !== 1 || !companies[0]) return { problem: 'The agents\' names on the factory do not all begin with the same company, so the portal can\'t tell which are this fleet\'s. Use fleet approve.' };
    const transport = this.transport(session, fresh);
    let { cloud } = await cloudFromFactory(transport);
    if (!cloud) {
      // The factory does not say; the skill Thanos has does.
      const has = await transport.request('GET', `/api/v1/agents/${encodeURIComponent(found.agents.find((a) => a.role === 'thanos')!.id)}/skills`);
      const ids = ((has.body as { adopted?: Array<{ id?: string }> } | null)?.adopted ?? []).map((s) => s.id);
      cloud = ids.includes(GCP_THANOS_SKILL) && !ids.includes(AWS_THANOS_SKILL) ? 'gcp' : undefined;
    }
    return {
      transport, factory: this.o.factoryUrl, company: companies[0], definition: definitionForCloud(buildDefinition({ commit: 'portal image' }), cloud ?? 'unknown'),
      packages: (skill) => packageHashes(skill),
    };
  }

  /** What is to approve now. `fresh`: nothing that was read a moment ago counts. */
  async view(session: PortalSession, fresh = false): Promise<FleetApprovalsView> {
    try {
      const o = await this.opts(session, fresh);
      if ('problem' in o) return o;
      const list = await readApprovals(o);
      this.shown.delete(list.id);
      this.shown.set(list.id, list);
      if (this.shown.size > LISTS_KEPT) this.shown.delete(this.shown.keys().next().value!);
      return { list };
    } catch (e) {
      return { problem: `The portal can't see what is to approve: ${e instanceof Error ? e.message : String(e)}.` };
    }
  }

  /** What is on a list, in words for a record; of one nobody read here, only that. */
  words(id: unknown): string {
    const list = typeof id === 'string' ? this.shown.get(id) : undefined;
    return list ? `${list.agents.map(agentLine).join('; ')}` : 'not a list this portal has shown';
  }

  /** Approves the list with this id, as this person. */
  async approve(session: PortalSession, id: unknown, said: Said): Promise<ApproveAnswer> {
    if (typeof id !== 'string' || !id) return { status: 400, body: { message: 'Send the id of the list to approve.' } };
    if (this.busy) return { status: 409, body: { message: 'Somebody is approving right now. Read the list again in a moment.' } };
    if (!this.shown.has(id)) {
      const now = await this.view(session, true);
      return { status: 409, body: 'problem' in now ? { message: `Nothing was approved. ${now.problem}` } : { message: 'Nothing was approved: this portal has not shown a list with that id since it started. Read the one there is now.', list: now.list } };
    }
    this.busy = true;
    // Only until the first thing is sent to the factory is it certain that nothing was approved.
    let done: Awaited<ReturnType<typeof approveList>> | undefined;
    try {
      const o = await this.opts(session, true);
      if ('problem' in o) return { status: 409, body: { message: o.problem } };
      const by = said.how === 'ai' ? { throughAi: said.ai, told: said.words } : { how: said.how };
      const record = (line: object) => { if (this.o.dataDir) appendRecord(join(this.o.dataDir, 'fleet-approvals.jsonl'), { at: new Date().toISOString(), list: id, person: session.principal, ...by, ...line }); };
      record({ event: 'asked' });
      done = await approveList({ ...o, id, said });
      record({ event: done.status, ...(done.status === 'changed' ? { now: done.list.id } : { catalog: done.list.catalog, asked: done.list.agents, results: done.results }) });
      if (done.status === 'changed') {
        this.shown.set(done.list.id, done.list);
        return { status: 409, body: { message: nothingToApprove(done.list) ? 'Nothing was approved: nothing is left to approve.' : 'Nothing was approved: the list has changed since it was read. Read the new one.', list: done.list } };
      }
      const refused = done.results.filter((x) => x.status !== 'approved');
      const why = refused.filter((x) => x.detail).slice(0, 3).map((x) => `${x.agent ? `${x.agent}: ` : ''}${x.what}: ${x.detail}`).join('. ');
      const notes = done.results.filter((x) => x.status === 'approved' && x.detail).map((x) => ` ${x.what} for ${x.agent}: ${x.detail}.`).join('');
      return done.status === 'done' ? { status: 200, body: { message: `Approved.${notes}`, results: done.results } }
        : { status: done.status === 'partly' ? 207 : whyStatus(why), body: { message: `${outcomeHeadline(done)} ${why}${notes && why ? '.' : ''}${notes}`, results: done.results } };
    } catch (e) {
      if (done) return { status: 503, body: { message: `${done.status === 'changed' ? 'Nothing was approved: the list has changed since it was read.' : outcomeHeadline(done)} The portal could not write that down: ${e instanceof Error ? e.message : String(e)}.`, results: done.results } };
      return { status: 503, body: { message: `The portal could not read what is to approve, so nothing was approved: ${e instanceof Error ? e.message : String(e)}.` } };
    } finally {
      this.busy = false;
      this.o.forget(session.id);
    }
  }
}
