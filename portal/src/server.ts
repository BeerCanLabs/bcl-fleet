// Minimal HTTP head for the portal (stub). Harness-neutral: no auth here; a deployment puts it behind its own
// sign-in (on a factory, the shared IdP; elsewhere, the adopter's). Dependencies are injected.
// Usage: node src/server.ts  (PORTAL_PORT, default 8787; PORTAL_DATA_DIR, default ./.portal-data)

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { type ConfigStore, FileConfigStore } from './config/store.ts';
import { resolveConfig, type ConfigOverrides } from './config/schema.ts';
import { InMemoryProductRegistry, slugify } from './registry/product.ts';
import { type IdentityApp, identitiesFor, installLinks } from './github/identities.ts';
import { type InstallationInspector, validateRepos } from './github/validate.ts';
import { unconfiguredRepoCreator } from '../../access/create-repo.ts';
import { unconfiguredBoardCreator } from '../../access/create-board.ts';
import { unconfiguredFirstCommitWriter } from '../../access/first-commit.ts';
import { unconfiguredRepoVisibility } from '../../access/visibility.ts';
import type { BoardCreator, FirstCommitWriter, RepoCreator, RepoVisibilityChecker } from '../../access/interface.ts';
import { AccessLayerError } from '../../access/errors.ts';
import { confirmNewProduct, planNewProduct, type ConfirmNewProductInput, type NewProductDefaults } from './setup/new-product.ts';

export interface PortalDeps {
  registry: InMemoryProductRegistry;
  configs: ConfigStore;
  apps: IdentityApp[];            // from instance config
  inspector: InstallationInspector;
  /** Signed-in user; stub returns a fixed id. A real deployment derives it from its IdP session. */
  actor: (req: IncomingMessage) => string;
  /** Creates a brand-new product repo through an app installation token. */
  repoCreator?: RepoCreator;
  /** Creates and links the product's project board in the repo that was just created. */
  boardCreator?: BoardCreator;
  /** Writes sdlc.yaml as the first commit on that repo. */
  firstCommit?: FirstCommitWriter;
  /** Records whether Cody and Rev can see the new repo. */
  visibility?: RepoVisibilityChecker;
  /** New-product GitHub and board defaults (admin settings). Empty until the admin slice fills them. */
  newProductDefaults?: () => NewProductDefaults | Promise<NewProductDefaults>;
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

function statusFor(err: unknown): number {
  if (err instanceof AccessLayerError) return err.status;
  const code = (err as { code?: string }).code;
  if (code && /invalid|rejected/.test(code)) return 400;
  return 500;
}

export function createPortal(deps: PortalDeps) {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://portal.local');
      const parts = url.pathname.split('/').filter(Boolean);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FORM);
      }

      const defaults = async () => (await deps.newProductDefaults?.()) ?? {};
      const creator = deps.repoCreator ?? unconfiguredRepoCreator;
      const boards = deps.boardCreator ?? unconfiguredBoardCreator;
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
        const config = resolveConfig((await deps.configs.latest('__defaults__'))?.overrides ?? {});
        const out = await confirmNewProduct({
          registry: deps.registry,
          repoCreator: creator,
          boardCreator: boards,
          firstCommit: commits,
          visibility,
          defaults: await defaults(),
          input: (await body(req)) as ConfirmNewProductInput,
          maxRepos: config.repos.max_per_product,
        });
        return send(res, 201, out);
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
      if (req.method === 'GET' && parts.length === 3) return send(res, 200, { product });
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
      return send(res, 404, { error: 'not_found' });
    } catch (err) {
      send(res, statusFor(err), errorBody(err));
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
    repoCreator: unconfiguredRepoCreator,
    boardCreator: unconfiguredBoardCreator,
    firstCommit: unconfiguredFirstCommitWriter,
    visibility: unconfiguredRepoVisibility,
    newProductDefaults: () => ({}),
  }).listen(port, () => console.log(`portal stub on http://localhost:${port}`));
}
