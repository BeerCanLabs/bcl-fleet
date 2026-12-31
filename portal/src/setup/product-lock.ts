/** One piece of work at a time for each product, in the order it was asked for. Not to be used inside itself. */
export class ProductLock {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(productId: string, work: () => Promise<T>): Promise<T> {
    const before = this.tails.get(productId) ?? Promise.resolve();
    const mine = before.then(work, work);
    const tail = mine.catch(() => undefined);
    this.tails.set(productId, tail);
    try { return await mine; } finally { if (this.tails.get(productId) === tail) this.tails.delete(productId); }
  }
}
