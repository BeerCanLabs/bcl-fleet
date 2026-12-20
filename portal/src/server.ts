// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry, type TeamMember } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import { InMemoryApprovalStore } from './approval/store.ts';
import type { ApprovalInput } from './approval/count.ts';
import { parseEpicMap } from './epicmap/validate.ts';
import { parseFrontMatter, type EpicContext } from './dor/validate.ts';
import { checkStories, type StoryToCheck } from './quality/loop.ts';
import { GroomingWorkspace } from './grooming/workspace.ts';
import { formatBreakdown } from './grooming/breakdown.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  approvals?: InMemoryApprovalStore;
  grooming?: GroomingWorkspace;
}

const FORM = readFileSync(new URL('./ui/registration.html', import.meta.url), 'utf8');

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) { size += (c as Buffer).length; if (size > 64_000) throw new Error('body too large'); chunks.push(c as Buffer); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function errorBody(err: unknown) {
  const e = err as { code?: string; errors?: string[]; message?: string };
  return { error: e.code ?? 'error', errors: e.errors ?? [e.message ?? 'error'] };
}

export function createPortal(deps: PortalDeps) {
  const grooming = deps.grooming ?? new GroomingWorkspace({ approvals: deps.approvals });
  const approvals = deps.approvals ?? grooming.approvals;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FORM);
      }
      if (parts[0] !== 'api' || parts[1] !== 'products') return send(res, 404, { error: 'not_found' });

      if (req.method === 'POST' && parts.length === 2) {
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const product = await deps.registry.register((await body(req)) as never, config.repos.max_per_product);
        const links = installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID());
        return send(res, 201, { product, installLinks: links });
      }
      const id = parts[2] ?? '';
      const product = await deps.registry.get(id);
      if (!product) return send(res, 404, { error: 'product_not_found' });
      const latest = await deps.configs.latest(id);
      const config = resolveConfig(latest?.overrides ?? {});

      if (req.method === 'GET' && parts[3] === 'config')
        return send(res, 200, { productId: id, version: latest?.version ?? 0, overrides: latest?.overrides ?? {}, resolved: config });
      if (req.method === 'PUT' && parts[3] === 'config') {
        const v = await deps.configs.put(id, (await body(req)) as ConfigOverrides, deps.actor(req));
        return send(res, 200, { productId: id, version: v.version });
      }
      if (req.method === 'GET' && parts[3] === 'install-links')
        return send(res, 200, installLinks(deps.apps, identitiesFor(config.agents.optional), () => randomUUID()));
      if (req.method === 'GET' && parts[3] === 'checks')
        return send(res, 200, await validateRepos(deps.inspector, identitiesFor(config.agents.optional), product.repos));

      if (req.method === 'GET' && parts[3] === 'team' && parts.length === 4)
        return send(res, 200, { productId: id, team: product.team });
      if (req.method === 'PUT' && parts[3] === 'team' && parts.length === 4) {
        const bodyTeam = (await body(req)) as { team?: TeamMember[] };
        const updated = await deps.registry.setTeam(id, bodyTeam.team ?? []);
        return send(res, 200, { productId: id, team: updated.team });
      }

      if (parts[3] === 'items') {
        const team = product.team ?? [];
        const roles = config.approval_rule.roles;
        if (req.method === 'POST' && parts.length === 4) {
          const input = (await body(req)) as { id?: string; version?: number };
          const item = approvals.putItem(id, String(input.id ?? ''), Number(input.version ?? 1));
          return send(res, 201, item);
        }
        const itemId = parts[4] ?? '';
        if (!itemId) return send(res, 404, { error: 'not_found' });
        if (req.method === 'GET' && parts.length === 5) {
          const item = approvals.getItem(id, itemId);
          if (!item) return send(res, 404, { error: 'item_not_found' });
          return send(res, 200, item);
        }
        if (req.method === 'PUT' && parts.length === 5) {
          const input = (await body(req)) as { version?: number };
          const item = approvals.putItem(id, itemId, Number(input.version));
          return send(res, 200, item);
        }
        if (parts[5] === 'approvals' && parts.length === 6) {
          if (req.method === 'POST') {
            const input = (await body(req)) as ApprovalInput;
            const rec = approvals.record(id, itemId, {
              memberId: String(input.memberId ?? ''),
              role: input.role,
              version: Number(input.version),
            }, team, roles);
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
        const actor = deps.actor(req);
        if (req.method === 'POST' && parts[4] === 'propose' && parts.length === 5) {
          const input = (await body(req)) as { prd?: string; start_number?: number };
          const record = grooming.propose({
            productId: id,
            prd: String(input.prd ?? ''),
            team: product.team ?? [],
            approval_rule: config.approval_rule,
            start_number: input.start_number,
          });
          return send(res, 201, {
            productId: id,
            status: record.proposal.status,
            packet: record.proposal.packet,
            epics: record.proposal.epics.map((e) => e.number),
          });
        }
        if (req.method === 'GET' && parts.length === 4) {
          try {
            const record = grooming.view(id, actor);
            return send(res, 200, {
              productId: id,
              status: record.proposal.status,
              packet: record.proposal.packet,
              epics: record.proposal.epics.map((e) => ({ number: e.number, title: e.title })),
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
          const input = (await body(req)) as { actor?: string; role?: string };
          const result = grooming.approveEpic({
            productId: id,
            epicNumber,
            actor: String(input.actor ?? actor),
            role: input.role,
          });
          return send(res, 201, result);
        }
        if (req.method === 'POST' && parts[4] === 'epics' && parts[6] === 'breakdown' && parts.length === 7) {
          const epicNumber = Number(parts[5]);
          try {
            const breakdown = grooming.breakdown(id, epicNumber);
            return send(res, 200, { ...breakdown, text: formatBreakdown(breakdown) });
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'epic_unapproved') return send(res, 409, errorBody(err));
            throw err;
          }
        }
      }
      if (req.method === 'POST' && parts[3] === 'ready' && parts.length === 4) {
        const input = (await body(req)) as {
          stories?: Array<{
            markdown?: string;
            header?: Record<string, unknown>;
            epic?: string | Record<string, unknown>;
            map?: string | Record<string, unknown>;
            mapLabel?: string;
            mapApprovedVersion?: number | null;
          }>;
        };
        const stories: StoryToCheck[] = (input.stories ?? []).map((s) => {
          const ctx: EpicContext = {};
          if (typeof s.epic === 'string') ctx.epic = parseFrontMatter(s.epic);
          else if (s.epic) ctx.epic = s.epic;
          if (typeof s.map === 'string') ctx.map = parseEpicMap(s.map);
          else if (s.map) ctx.map = s.map as never;
          ctx.approval = {
            label: s.mapLabel === 'epic-map:approved' || s.mapLabel === 'epic-map:proposed' ? s.mapLabel : null,
            approved_version: s.mapApprovedVersion ?? null,
          };
          return { markdown: s.markdown, header: s.header, ctx };
        });
        const results = checkStories(stories, { productId: id, config, team: product.team ?? [] });
        return send(res, 200, {
          productId: id,
          ready: results.every((r) => r.ready),
          stories: results,
        });
      }
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const status = code === 'item_not_found' || code === 'grooming_not_found' ? 404
        : code === 'epic_unapproved' ? 409
        : code === 'grooming_forbidden' ? 404
        : code && /invalid|rejected|not_found/.test(code) ? 400 : 500;
      send(res, status, errorBody(err));
    }
  });
}

/** Inspector used when no adapter is configured: everything reports not installed. */
export const unconfiguredInspector: InstallationInspector = {
  installation: async () => ({ installed: false }),
  probe: async () => ({ ok: false, reason: 'no access adapter configured' }),
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORTAL_PORT ?? 8787);
  createPortal({
    registry: new InMemoryProductRegistry(),
    configs: new FileConfigStore(process.env.PORTAL_DATA_DIR ?? '.portal-data'),
    apps: [], // supply from instance config
    inspector: unconfiguredInspector,
    actor: () => 'local-dev',
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
