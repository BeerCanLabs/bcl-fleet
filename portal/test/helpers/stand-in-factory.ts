// A stand-in for the Agent Factory's runs: waking an agent starts a run, as in docs/flow-handoff.md, "How the factory
// starts an agent". `runsPerAgent` is how many runs of one agent may work at once; a wake of a busy agent is queued.
// `refuseBusy` answers 409 instead. Nothing here calls a model.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface StandInRun { runId: string; agentId: string; state: 'WORKING' | 'QUEUED' | 'DONE'; input: Record<string, unknown> }

export class StandInFactory {
  readonly runs: StandInRun[] = [];
  url = '';
  private server?: Server;
  private readonly runsPerAgent: number;
  private readonly refuseBusy: boolean;

  constructor(opts: { runsPerAgent: number; refuseBusy?: boolean }) {
    this.runsPerAgent = opts.runsPerAgent;
    this.refuseBusy = opts.refuseBusy ?? false;
  }

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const wake = /^\/api\/v1\/agents\/([a-z0-9-]+)\/wake$/.exec(req.url ?? '');
      if (!wake || req.method !== 'POST') return json(404, { error: 'not_found' });
      const agentId = wake[1]!;
      const busy = this.working(agentId).length >= this.runsPerAgent;
      if (busy && this.refuseBusy) return json(409, { error: 'agent_busy' });
      const run: StandInRun = { runId: `run-${this.runs.length + 1}`, agentId, state: busy ? 'QUEUED' : 'WORKING', input: (JSON.parse(raw) as { input: Record<string, unknown> }).input };
      this.runs.push(run);
      return json(202, { runId: run.runId, agentId, state: run.state });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  working(agentId: string): StandInRun[] {
    return this.runs.filter((r) => r.agentId === agentId && r.state === 'WORKING');
  }

  /** Ends a run; the next queued run of that agent starts. */
  end(runId: string): void {
    const run = this.runs.find((r) => r.runId === runId)!;
    run.state = 'DONE';
    const next = this.runs.find((r) => r.agentId === run.agentId && r.state === 'QUEUED');
    if (next) next.state = 'WORKING';
  }

  stop(): void { this.server?.close(); }
}
