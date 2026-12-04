// Optional dedicated bounded pool. Not constructed by any runtime factory.
// TLS/target checks come from the unchanged canonical adapter options.
import postgres from 'postgres';
import { postgresOptions, type PostgresQuery, type PostgresSettings, type TransactionSettings } from './postgres-database.js';
import { AppleBudget } from './apple-budget.js';
export type AppleDatabaseTestObserver = (event: 'before-commit') => void;

export class AppleBoundedDatabase {
  readonly #sql: ReturnType<typeof postgres>;
  readonly #testObserver?: AppleDatabaseTestObserver;
  constructor(connectionString: string, settings: PostgresSettings = {}, testObserver?: AppleDatabaseTestObserver) {
    const max = settings.maxConnections ?? 1;
    if (!Number.isInteger(max) || max < 1 || max > 2) throw new TypeError('Use at most two private Apple database connections.');
    if (testObserver !== undefined && typeof testObserver !== 'function') throw new TypeError('Invalid private Apple database test observer.');
    this.#testObserver = testObserver;
    this.#sql = postgres(connectionString, { ...postgresOptions(connectionString, { ...settings, maxConnections: max }),
      connect_timeout: 2, queue_timeout: 1, query_timeout: 1, cancel_timeout: 0.5 });
  }
  forBudget(budget: AppleBudget) {
    if (!(budget instanceof AppleBudget)) throw new TypeError('A shared Apple request budget is required.');
    const withTransaction = async <T>(work: (tx: PostgresQuery) => Promise<T>, settings: TransactionSettings = {}): Promise<T> => {
      const isolation = settings.isolation ?? 'read committed';
      if (!['read committed', 'repeatable read', 'serializable'].includes(isolation)) throw new TypeError('Invalid transaction isolation.');
      budget.assert();
      return this.#sql.begin(`isolation level ${isolation}${settings.readOnly ? ' read only' : ''}`, async sql => {
        budget.assert();
        const query: PostgresQuery = { query: async (statement, parameters = []) => {
          budget.assert();
          const rows = await sql.unsafe(statement, parameters as never[], { prepare: false }).signal(budget.signal());
          return Array.from(rows, row => ({ ...row }));
        } };
        await query.query(`SELECT pg_catalog.set_config('search_path','pg_catalog, ghost_signal, pg_temp',true),
          pg_catalog.set_config('statement_timeout','900ms',true),pg_catalog.set_config('lock_timeout','500ms',true),
          pg_catalog.set_config('idle_in_transaction_session_timeout','1000ms',true)`);
        const result = await work(query); budget.assert();
        // Trusted synchronous test-only observation; no SQL/parameters/rows.
        // No runtime factory configures it. Automatic COMMIT follows handoff.
        this.#testObserver?.('before-commit'); budget.assert(); return result;
      }) as Promise<T>;
    };
    return Object.freeze({ withTransaction, query: (sql: string, parameters?: unknown[]) => withTransaction(tx => tx.query(sql, parameters)) });
  }
  async close(): Promise<void> { await this.#sql.end({ timeout: 2 }); }
}
