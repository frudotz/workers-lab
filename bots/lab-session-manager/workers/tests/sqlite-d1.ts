// @ts-expect-error The repository typechecks Workers types only; Node runs this fixture.
import { readFileSync } from 'node:fs';
// @ts-expect-error The repository typechecks Workers types only; Node runs this fixture.
import { DatabaseSync } from 'node:sqlite';

export function sqliteD1() {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = 'bots/lab-session-manager/workers/migrations';
  for (const file of ['0001_engine', '0002_seen_updates', '0100_lab_session_manager', '0101_lab_delivery']) {
    sqlite.exec(readFileSync(`${migrations}/${file}.sql`, 'utf8'));
  }
  const db = {
    prepare(sql: string) {
      const statement = sqlite.prepare(sql);
      let bindings: (string | number | null)[] = [];
      const params = () => {
        const indexed = Array.from(sql.matchAll(/\?(\d+)/g), (m) => m[1]!);
        return indexed.length ? [Object.fromEntries(indexed.map((i) => [`?${i}`, bindings[Number(i) - 1]!]))] : bindings;
      };
      const bound = {
        bind(...values: (string | number | null)[]) { bindings = values; return bound; },
        async first() { return statement.get(...params()) ?? null; },
        async all() { return { results: statement.all(...params()).map((row: Record<string, unknown>) => ({ ...row })) }; },
        run() { return { success: true, meta: { changes: Number(statement.run(...params()).changes) } }; },
      };
      return bound;
    },
    async batch(statements: { run(): unknown }[]) {
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as D1Database;
  return { db, sqlite };
}
