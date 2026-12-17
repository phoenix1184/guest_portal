import type { Pool, PoolClient, QueryConfig, QueryResult, QueryResultRow } from "pg";
import { ROUTER_REFERENCE_INVENTORY_SQL } from "./admin-prod-src-router-reference-inventory.js";

// Restricted PG-compatible facade: only the exact single inventory SQL argument is supported.
// No callbacks or arbitrary SQL. Construction never acquires a connection or runs commands.
// The supplied pool remains owned by its caller and its configuration is not changed.
export function createRouterReadClient(pool: Pick<Pool, "connect">, options: {
  acquireTimeoutMs?: number;
} = {}): Readonly<Pick<PoolClient, "query">> {
  const acquireTimeoutMs = options.acquireTimeoutMs ?? 5000;
  if (!Number.isSafeInteger(acquireTimeoutMs) || acquireTimeoutMs < 1 || acquireTimeoutMs > 5000) {
    throw new Error("ROUTER_INVENTORY_TIMEOUT_INVALID");
  }

  async function acquire(): Promise<PoolClient> {
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const connection = pool.connect().then(client => {
      if (expired) {
        client.release(true);
        throw new Error("ROUTER_INVENTORY_ACQUIRE_TIMEOUT");
      }
      return client;
    });
    try {
      return await Promise.race([
        connection,
        new Promise<PoolClient>((_resolve, reject) => {
          timer = setTimeout(() => {
            expired = true;
            reject(new Error("ROUTER_INVENTORY_ACQUIRE_TIMEOUT"));
          }, acquireTimeoutMs);
        })
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function query<Row extends QueryResultRow = QueryResultRow>(...args: unknown[]): Promise<QueryResult<Row>> {
    if (args.length !== 1 || args[0] !== ROUTER_REFERENCE_INVENTORY_SQL) {
      throw new Error("ROUTER_INVENTORY_QUERY_NOT_ALLOWED");
    }
    const client = await acquire();
    let discard = true;
    async function execute<ResultRow extends QueryResultRow = QueryResultRow>(text: string): Promise<QueryResult<ResultRow>> {
      const command: QueryConfig & { query_timeout: number } = { text, query_timeout: 12000 };
      return client.query<ResultRow>(command);
    }
    try {
      await execute("BEGIN READ ONLY");
      await execute("SET LOCAL statement_timeout = '10s'");
      const result = await execute<Row>(ROUTER_REFERENCE_INVENTORY_SQL);
      await execute("COMMIT");
      discard = false;
      return result;
    } finally {
      // Never return an uncommitted, failed or timed-out connection to the pool.
      client.release(discard);
    }
  }

  return Object.freeze({ query: query as PoolClient["query"] });
}
