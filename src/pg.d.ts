declare module "pg" {
  export class Pool {
    constructor(config: {
      connectionString: string;
      max: number;
      connectionTimeoutMillis: number;
      statement_timeout: number;
    });
    query(sql: string, args?: unknown[]): Promise<{ rows: any[] }>;
    on(event: "error", handler: (e: Error) => void): void;
    end(): Promise<void>;
  }
}
