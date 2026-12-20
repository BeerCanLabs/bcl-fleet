import type { JurorStatus } from './types.ts';

export interface Attempt<T> {
  status: JurorStatus | 'ok';
  value?: T;
}

export interface PanelMember<T> {
  id: string;
  model: string;
  status: JurorStatus;
  value?: T;
  replaced: boolean;
}

export interface PanelClient<T> {
  models: string[];
  run(id: string, model: string): Promise<T>;
}

/**
 * Fill a panel of `count` usable results. A failed, timed-out or unusable reply is asked once more,
 * then replaced by another approved model. The panel never shrinks.
 */
export async function fillPanel<T>(
  count: number,
  idPrefix: 'juror' | 'voter',
  client: PanelClient<T>,
  usable: (value: T) => boolean,
): Promise<{ members: PanelMember<T>[]; complete: boolean; reason?: string }> {
  const members: PanelMember<T>[] = [];
  let modelIndex = 0;
  const nextModel = () => {
    const model = client.models[modelIndex % client.models.length] ?? `model-${modelIndex}`;
    modelIndex += 1;
    return model;
  };

  for (let i = 1; i <= count; i++) {
    const id = `${idPrefix}-${i}`;
    let model = nextModel();
    let replaced = false;
    let value: T | undefined;
    let status: JurorStatus = 'failed';

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const result = await client.run(id, model);
        if (usable(result)) {
          value = result;
          status = replaced ? 'replaced' : 'ok';
          break;
        }
        status = 'invalid';
      } catch (err) {
        status = err instanceof Error && /timeout/i.test(err.message) ? 'timeout' : 'failed';
      }
      if (attempt === 1) {
        model = nextModel();
        replaced = true;
      }
    }

    members.push({ id, model, status: value !== undefined ? status : status, value, replaced });
    if (value === undefined) {
      return { members, complete: false, reason: `${id} had no usable reply after retry and replacement` };
    }
  }

  if (members.length !== count || members.some((m) => m.value === undefined)) {
    return { members, complete: false, reason: 'panel shrank below the configured juror count' };
  }
  return { members, complete: true };
}
