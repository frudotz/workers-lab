// Exercise deployed SQL and schema constraints with SQLite while the Telegram APIs stay local.
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import * as fake from '../../../../workers-engine-tgcloud/testing/fake-sdk.mjs';

const ddl = [];
let sqlite;
let sendHook;
export const { cache, calls, EndpointError, kv, queued, sent, tasks } = fake;

export const api = new Proxy({}, { get: (_, method) => async (params) => {
  if (method === 'sendMessage') await sendHook?.(params);
  return fake.api[method](params);
} });
export const onSend = (hook) => { sendHook = hook; };

export function reset() {
  fake.reset();
  sendHook = undefined;
  sqlite?.close();
  sqlite = new DatabaseSync(':memory:');
  for (const sql of ddl) sqlite.exec(sql);
}

function column(name, type) {
  const constraints = [];
  const col = {
    name, type, constraints,
    primaryKey: () => (constraints.push('PRIMARY KEY'), col),
    notNull: () => (constraints.push('NOT NULL'), col),
  };
  return col;
}
export const text = (name) => column(name, 'TEXT');
export const integer = (name) => column(name, 'INTEGER');
export const uniqueIndex = (name) => ({ on: (...cols) => ({ name, cols, unique: true }) });
export const index = (name) => ({ on: (...cols) => ({ name, cols, unique: false }) });

export function table(name, columns, indexes) {
  const t = { ...columns, _name: name };
  const definitions = Object.values(columns).map((c) => [c.name, c.type, ...c.constraints].join(' '));
  ddl.push(`CREATE TABLE ${name} (${definitions.join(', ')})`);
  for (const idx of Object.values(indexes?.(t) ?? {})) {
    ddl.push(`CREATE ${idx.unique ? 'UNIQUE ' : ''}INDEX ${idx.name} ON ${name} (${idx.cols.map((c) => c.name).join(', ')})`);
  }
  return t;
}

export const eq = (col, value) => ({ sql: col.name + ' = ?', args: [value] });
export const desc = (col) => col.name + ' DESC';

function run(sql, args = []) {
  const statement = sqlite.prepare(sql);
  const params = Array.isArray(args) ? args : [args];
  if (/\bRETURNING\b/i.test(sql)) {
    const rows = statement.all(...params).map((row) => ({ ...row }));
    return { rows, rowsAffected: rows.length };
  }
  return { rowsAffected: statement.run(...params).changes, rows: [] };
}

export const db = {
  run: async (sql, args) => run(sql, args),
  all: async (sql, args = {}) => sqlite.prepare(sql).all(args).map((row) => ({ ...row })),
  get: async (sql, args = {}) => sqlite.prepare(sql).get(args) ?? null,
  $count: async (t) => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t._name}`).get().n,
  select: () => ({
    from(t) {
      let filter;
      let order;
      let limit;
      const projection = Object.entries(t).filter(([key]) => key !== '_name').map(([key, c]) => `${c.name} AS ${key}`);
      const all = async () => {
        let sql = `SELECT ${projection.join(', ')} FROM ${t._name}`;
        if (filter) sql += ` WHERE ${filter.sql}`;
        if (order) sql += ` ORDER BY ${order}`;
        if (limit) sql += ` LIMIT ${limit}`;
        return sqlite.prepare(sql).all(...(filter?.args ?? [])).map((row) => ({ ...row }));
      };
      const q = {
        where: (w) => ((filter = w), q),
        orderBy: (o) => ((order = o), q),
        limit: (n) => ((limit = n), q),
        all,
        get: async () => (await all())[0] ?? null,
      };
      return q;
    },
  }),
  insert: (t) => ({
    values(values) {
      let conflict;
      const q = {
        onConflictDoUpdate: (options) => ((conflict = options), q),
        run: async () => {
          for (const row of [values].flat()) {
            const keys = Object.keys(row);
            const args = Object.values(row);
            let sql = `INSERT INTO ${t._name} (${keys.map((key) => t[key].name).join(', ')})
                       VALUES (${keys.map(() => '?').join(', ')})`;
            if (conflict) {
              const set = Object.keys(conflict.set).map((key) => `${t[key].name} = ?`);
              sql += ` ON CONFLICT (${conflict.target.name}) DO UPDATE SET ${set.join(', ')}`;
              args.push(...Object.values(conflict.set));
            }
            run(sql, args);
          }
        },
      };
      return q;
    },
  }),
  delete: (t) => ({
    where: (filter) => ({ run: async () => run(`DELETE FROM ${t._name} WHERE ${filter.sql}`, filter.args) }),
  }),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'sdk' || specifier === 'sdk/db') return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
