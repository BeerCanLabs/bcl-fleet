// Where Thanos's results go besides the state directory. On a factory the state directory is a working copy for one
// command (portal-state.ts), and each result is written back to the Product Portal as soon as it is known.

import type { CicdJobRecord } from './cicd-job.ts';
import type { Preview, PreviewSettings } from './previews.ts';
import type { DeploymentRecord, InfraRecord } from './record.ts';
import type { Turn } from './turns.ts';

export interface TurnReleased { pr: number; sha: string; at: string }

export interface ResultsSink {
  infra(r: InfraRecord): Promise<void>;
  deployment(r: DeploymentRecord): Promise<void>;
  cleared(product: string, environment: string): Promise<void>;
  previews(product: string, change: { settings?: PreviewSettings; previews?: Preview[] }): Promise<void>;
  job(r: CicdJobRecord): Promise<void>;
  turn(product: string, environment: string, turn: Turn): Promise<void>;
  /** What Tessa said last about being finished with a version, if anything. */
  released(product: string, environment: string): Promise<TurnReleased | undefined>;
  /** Asks again whether Thanos may create and deploy, and puts the answer in the working copy. Throws when it cannot be asked. */
  refreshSwitch(product: string): Promise<void>;
}

const sinks = new Map<string, ResultsSink>();
export const setSink = (stateDir: string, sink: ResultsSink): void => { sinks.set(stateDir, sink); };
export const sinkOf = (stateDir: string): ResultsSink | undefined => sinks.get(stateDir);
