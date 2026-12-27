// The part of pg that thanos/sample-product uses. Its real types are not installed where thanos/ is type-checked.
declare module 'pg' {
  export interface QueryResult { rows: any[] }
  export class Pool {
    constructor(options?: Record<string, unknown>);
    query(text: string, values?: unknown[]): Promise<QueryResult>;
    on(event: 'error', listener: (error: Error) => void): this;
    end(): Promise<void>;
  }
  const pg: { Pool: typeof Pool };
  export default pg;
}
