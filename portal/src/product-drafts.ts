// Draft revisions with a file for each product, so publishing one product's draft does not write every product's drafts
// again (portal/README.md, "Speed with many products"). It uses the draft store of portal/src/intake/ as it is: one for
// each product, each with a folder of its own, <dataDir>/drafts/<productId>/.

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writeDataFileSync } from './data-folder-write.ts';
import { DraftStore, type DraftRevision } from './intake/drafts.ts';

const PRODUCT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class ProductDraftStore extends DraftStore {
  private readonly dir: string;
  /**
   * The one drafts.json an earlier portal kept for every product. It supplies the products that have no folder of their
   * own yet, and it is never written.
   */
  private readonly earlier: DraftStore;
  private readonly stores = new Map<string, DraftStore>();

  constructor(dataDir: string) {
    super();
    this.dir = join(dataDir, 'drafts');
    this.earlier = new DraftStore({ dataDir });
  }

  private folder(productId: string): string | null {
    return PRODUCT_ID.test(productId) ? join(this.dir, productId) : null;
  }

  /** The store to read a product's drafts from. */
  private read(productId: string): DraftStore {
    const open = this.stores.get(productId);
    if (open) return open;
    const folder = this.folder(productId);
    if (!folder || !existsSync(join(folder, 'drafts.json'))) return this.earlier;
    const store = new DraftStore({ dataDir: folder });
    this.stores.set(productId, store);
    return store;
  }

  /** The store to publish to. A product's earlier drafts are copied into its folder first, so its history goes on. */
  private write(productId: string): DraftStore {
    const folder = this.folder(productId);
    if (!folder) throw new Error('drafts are kept only for a registered product id');
    const open = this.read(productId);
    if (open !== this.earlier) return open;
    const history = this.earlier.history(productId);
    if (history.length) {
      mkdirSync(folder, { recursive: true });
      writeDataFileSync(join(folder, 'drafts.json'), JSON.stringify({ drafts: history }, null, 2));
    }
    const store = new DraftStore({ dataDir: folder });
    this.stores.set(productId, store);
    return store;
  }

  override publish(opts: Parameters<DraftStore['publish']>[0]): DraftRevision {
    return this.write(opts.productId).publish(opts);
  }

  override publishFromArchie(opts: Parameters<DraftStore['publishFromArchie']>[0]): DraftRevision {
    return this.write(opts.productId).publishFromArchie(opts);
  }

  override current(productId: string): DraftRevision | null { return this.read(productId).current(productId); }
  override history(productId: string): DraftRevision[] { return this.read(productId).history(productId); }
  override get(productId: string, revision: number): DraftRevision | null { return this.read(productId).get(productId, revision); }
}
