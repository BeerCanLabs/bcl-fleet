// The fleet admin's recorded choice, as the portal writes it, for tests of what Thanos does once he is on.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { switchPath } from '../src/switch.ts';

export function switchedOn(stateDir: string, products = ['notes', 'notes2', 'gnotes', 'shop', 'shop-eu', 'blog', 'customer-loyalty-and-rewards-programme-us', 'customer-loyalty-and-rewards-programme-eu']): string {
  for (const product of products) {
    const path = switchPath(stateDir, product);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ product, thanos: 'on', deploy: true }));
  }
  return stateDir;
}
