// Per-product start state used by Flow's start check. A deploy freeze holds new small work.

export class InMemoryProductStartState {
  private frozen = new Set<string>();

  setDeployFreeze(productId: string, frozen: boolean): { productId: string; deployFreeze: boolean } {
    const id = productId.trim();
    if (frozen) this.frozen.add(id);
    else this.frozen.delete(id);
    return { productId: id, deployFreeze: frozen };
  }

  isDeployFrozen(productId: string): boolean {
    return this.frozen.has(productId);
  }

  get(productId: string): { productId: string; deployFreeze: boolean } {
    return { productId, deployFreeze: this.isDeployFrozen(productId) };
  }
}
