import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  basics, createBot, handleCallbackQuery, handleMessage, TelegramError,
  type BotContext, type EndpointContext, type TaskContext,
} from '@workers-lab/engine';
import { fakeCore, fakeMessage, fakeCallback } from '../../../../workers-engine/tests/fixtures/telegram';
import labBot, { checkinEndpoint, minuteSweep, quizAnswerEndpoint, sessionState } from '../module';
import { QUIZ_QUESTIONS } from '../quiz';
import { dispatchDueReminders, nextDueAt, parseLocalRemind, sendReminder } from '../reminders';
import { createSession, sendSessionSummary, type SessionRow } from '../sessions';
import { sqliteD1 } from './sqlite-d1';

const bot = createBot([basics, labBot]);

/**
 * A D1 fake with the module's own semantics: session lookups come from a map, and the idempotent
 * check-in / quiz INSERTs return a row only the first time a (user, key) is written — exactly what
 * `ON CONFLICT DO NOTHING RETURNING` does in real D1. Every intercepted statement is still recorded.
 */
function withLabData(core: BotContext, sessions: Record<string, SessionRow>): BotContext {
  const fake = core.env.DB as unknown as {
    statements: { sql: string; binds: unknown[] }[];
    prepare(sql: string): unknown;
  };
  const checkins = new Set<string>();
  const answers = new Set<string>();
  const record = (sql: string, binds: unknown[]) => fake.statements.push({ sql, binds });
  const once = (seen: Set<string>, key: string, row: () => unknown) => (seen.has(key) ? null : (seen.add(key), row()));
  const wrapped = {
    ...fake,
    prepare(sql: string) {
      if (sql.startsWith('SELECT') && /FROM lab_sessions/.test(sql) && sql.includes('WHERE code = ?')) {
        return {
          bind: (...b: unknown[]) => ({
            first: async () => { record(sql, b); return sessions[b[0] as string] ?? null; },
            all: async () => { record(sql, b); return { results: [] }; },
          }),
        };
      }
      if (sql.startsWith('INSERT INTO lab_checkins')) {
        return {
          bind: (...b: unknown[]) => ({
            first: async () => { record(sql, b); return once(checkins, `${b[0]}:${b[1]}`, () => ({ session_code: b[1] })); },
          }),
        };
      }
      if (sql.startsWith('INSERT INTO lab_quiz_answers')) {
        return {
          bind: (...b: unknown[]) => ({
            first: async () => { record(sql, b); return once(answers, `${b[0]}:${b[1]}`, () => ({ choice: b[2] })); },
          }),
        };
      }
      return fake.prepare(sql);
    },
  } as unknown as D1Database;
  return { ...core, env: { ...core.env, DB: wrapped } };
}

/** Wraps the fake DB so trackUserMiddleware sees this user row (tz_offset in minutes east of UTC). */
function withUser(core: BotContext, row: Record<string, unknown>): BotContext {
  const db = core.env.DB;
  const wrapped = {
    ...db,
    prepare(sql: string) {
      if (sql.startsWith('INSERT INTO users')) {
        return {
          bind: () => ({
            first: async () => ({ id: 42, chat_id: 42, tz_offset: 0, blocked: 0, banned: 0, ...row }),
          }),
        };
      }
      return db.prepare(sql);
    },
  } as unknown as D1Database;
  return { ...core, env: { ...core.env, DB: wrapped } };
}

type Keyboard = { inline_keyboard: { text: string; callback_data?: string }[][] };

async function at(unixSec: number, fn: () => Promise<unknown>): Promise<void> {
  const real = Date.now;
  Date.now = () => unixSec * 1000;
  try {
    await fn();
  } finally {
    Date.now = real;
  }
}

// ---------- time-zone math: one cron, dispatch by time ----------

test('reminders: the same local 09:30 is a different UTC instant in every time zone', () => {
  const now = 1_800_000_000; // 08:00:00 UTC exactly
  assert.equal(nextDueAt(now, 180, 9, 30), now + 81_000); // UTC+3 → 06:30 UTC next day
  assert.equal(nextDueAt(now, -300, 9, 30), now + 23_400); // UTC-5 → 14:30 UTC today
  assert.equal(nextDueAt(now, 330, 9, 30), now + 72_000); // UTC+05:30 → 04:00 UTC next day
  // a time already past locally, or exactly now, is always tomorrow (strictly the next occurrence)
  assert.equal(nextDueAt(now, 0, 8, 0), now + 86_400);
  assert.equal(nextDueAt(now, 0, 8, 1), now + 60);
});

test('reminders: parseLocalRemind takes a wall-clock time plus text, and refuses the rest', () => {
  assert.deepEqual(parseLocalRemind('09:30 çay iç'), { hour: 9, minute: 30, text: 'çay iç' });
  assert.deepEqual(parseLocalRemind('23:59  lab check-in '), { hour: 23, minute: 59, text: 'lab check-in' });
  assert.equal(parseLocalRemind('24:00 gece yarısı'), null);
  assert.equal(parseLocalRemind('09:60 dakika'), null);
  assert.equal(parseLocalRemind('10m çay'), null); // relative times belong to the engine's reminders module
  assert.equal(parseLocalRemind('09:30'), null);
});

test('reminders: /remind stores the next local occurrence for the /tz offset and answers in local time', async () => {
  const { core, api, db } = fakeCore();
  const userCore = { ...withUser(core, { tz_offset: 180 }), bot }; // a UTC+3 user
  await at(1_800_000_000, () => handleMessage(bot.registry, fakeMessage('/remind 09:30 çay'), userCore));
  const ins = db.statements.find((s) => /INSERT INTO lab_reminders/.test(s.sql))!;
  assert.ok(ins);
  assert.equal(ins.binds[0], 42); // user
  assert.equal(ins.binds[2], 'çay');
  assert.equal(ins.binds[3], 1_800_000_000 + 81_000); // 09:30 UTC+3 = 06:30 UTC
  assert.match(String(api.sent()[0]?.text), /09:30 \(UTC\+3\)/);
});

const fixedNow = 1_800_000_000;
const seedSession = async (db: D1Database, code: string, closesAt = fixedNow - 10) => {
  await createSession(db, { code, title: 'Firewall basics', opensAt: fixedNow - 60, closesAt });
  return (await db.prepare('SELECT session_id FROM lab_sessions WHERE code = ?').bind(code).first<{ session_id: string }>())!.session_id;
};

test('cron advances summaries despite a queue failure and reclaims reminders when the lease expires', async () => {
  const { db, sqlite } = sqliteD1();
  const sessionId = await seedSession(db, 'lab1');
  sqlite.exec(`INSERT INTO lab_reminders (user_id, chat_id, text, due_at, created_at)
    VALUES (42, 42, 'Break', ${fixedNow + 30}, ${fixedNow})`);
  const { core } = fakeCore({ DB: db, ADMIN_CHAT_IDS: '42' });
  const enqueued: { name: string; input: unknown; delay?: number }[] = [];
  let fail = true;
  const c = { ...core, enqueue: async (name: string, input: unknown, opts?: { delay?: number }) => {
    if (name === 'sendReminder' && fail) throw new Error('Queue refused reminder');
    enqueued.push({ name, input, delay: opts?.delay });
  } };
  await at(fixedNow, () => minuteSweep(c));
  assert.deepEqual(enqueued, [{ name: 'sendSessionSummary', input: { code: 'lab1', sessionId }, delay: undefined }]);
  fail = false;
  await at(fixedNow + 299, () => dispatchDueReminders(c));
  assert.equal(enqueued.length, 1);
  await at(fixedNow + 300, () => dispatchDueReminders(c));
  assert.deepEqual(enqueued[1], { name: 'sendReminder', input: { reminderId: 1 }, delay: 0 });
  sqlite.close();
});

test('reminder send claims atomically and retries only after the persisted 429 wait', async () => {
  const { db, sqlite } = sqliteD1();
  sqlite.exec("INSERT INTO lab_reminders (user_id, chat_id, text, due_at, created_at) VALUES (42, 42, 'Break', 1, 1)");
  const { core, api } = fakeCore({ DB: db });
  const attempts: number[] = [];
  const jobs: unknown[] = [];
  const send = api.sendMessage.bind(api);
  api.sendMessage = async (args) => {
    attempts.push(Number(args.chat_id));
    if (attempts.length === 1) throw new TelegramError('sendMessage', 429, 'Wait', 7);
    return send(args);
  };
  const c: TaskContext = { ...core, task: { name: 'sendReminder', enqueuedAt: 0, attempts: 0 },
    enqueue: async (name, input, options) => void jobs.push({ name, input, options }) };
  const run = () => sendReminder({ reminderId: 1 }, c);
  await at(fixedNow, () => Promise.all([run(), run()]));
  assert.deepEqual(attempts, [42]);
  assert.deepEqual(jobs, [{ name: 'sendReminder', input: { reminderId: 1 }, options: { delay: 7 } }]);
  await at(fixedNow + 6, run);
  assert.deepEqual(attempts, [42]);
  await at(fixedNow + 7, () => Promise.all([run(), run()]));
  assert.deepEqual(attempts, [42, 42]);
  assert.equal(api.sent().length, 1);
  sqlite.close();
});

// ---------- quiz ----------

test('quiz: /quiz asks in chat, the first callback answer is recorded, malformed and replayed ones are not', async () => {
  const { core, api, db } = fakeCore();
  const lab1 = { code: 'lab1', title: 'Firewall temelleri', opens_at: 1, closes_at: 2 };
  const botCore = { ...withLabData(core, { lab1 }), bot };
  await handleMessage(bot.registry, fakeMessage('/quiz'), botCore);
  const first = api.sent()[0]!;
  assert.match(String(first.text), /Question 1\/3/);
  const markup = first.reply_markup as Keyboard;
  assert.equal(markup.inline_keyboard.length, QUIZ_QUESTIONS[0]!.choices.length);
  const correct = markup.inline_keyboard[QUIZ_QUESTIONS[0]!.correct]![0]!.callback_data!;

  await handleCallbackQuery(bot.registry, fakeCallback(correct), botCore);
  let inserts = db.statements.filter((s) => /INSERT INTO lab_quiz_answers/.test(s.sql));
  assert.equal(inserts.length, 1);
  assert.deepEqual(inserts[0]!.binds.slice(0, 3), [42, QUIZ_QUESTIONS[0]!.id, QUIZ_QUESTIONS[0]!.correct]);
  assert.equal(api.sent('answerCallbackQuery')[0]?.text, '✅'); // the first answer counts

  // malformed callback data is refused and nothing is recorded (fail closed)
  await handleCallbackQuery(bot.registry, fakeCallback('quiz:nope:99'), botCore);
  assert.equal(db.statements.filter((s) => /INSERT INTO lab_quiz_answers/.test(s.sql)).length, 1);
  const warned = api.sent('answerCallbackQuery').filter((p) => p.text).at(-1);
  assert.match(String(warned?.text), /Invalid choice/);

  // replaying the answered question writes the same row again only as a no-op conflict: one logical
  // answer, and the handler reports "already answered" instead of re-recording
  await handleCallbackQuery(bot.registry, fakeCallback(correct), botCore);
  inserts = db.statements.filter((s) => /INSERT INTO lab_quiz_answers/.test(s.sql));
  assert.equal(inserts.length, 2); // the idempotent INSERT runs, but …
  assert.equal(new Set(inserts.map((s) => JSON.stringify(s.binds))).size, 1); // … it is the same row
  const again = api.sent('answerCallbackQuery').filter((p) => p.text).at(-1);
  assert.match(String(again?.text), /already answered/);
});

// ---------- check-in ----------

test('check-in: an open session records the opting-in user; an unknown code is refused', async () => {
  const { core, api, db } = fakeCore();
  const lab1 = { code: 'lab1', title: 'Firewall temelleri', opens_at: 1, closes_at: 2 };
  const botCore = { ...withLabData(core, { lab1 }), bot };
  const trUser = { id: 42, is_bot: false, first_name: 'Ada', language_code: 'tr' };

  await handleMessage(bot.registry, fakeMessage('/checkin lab1', { from: trUser }), botCore);
  const ins = db.statements.find((s) => /INSERT INTO lab_checkins/.test(s.sql))!;
  assert.ok(ins);
  assert.deepEqual(ins.binds.slice(0, 2), [42, 'lab1']);
  assert.match(String(api.sent()[0]?.text), /Giriş yapıldı/);

  // the same user again: one row, a friendly "already" reply
  await handleMessage(bot.registry, fakeMessage('/checkin lab1', { from: trUser }), botCore);
  const rows = db.statements.filter((s) => /INSERT INTO lab_checkins/.test(s.sql));
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((s) => JSON.stringify(s.binds))).size, 1);
  assert.match(String(api.sent().at(-1)?.text), /Zaten giriş yapmışsın/);

  await handleMessage(bot.registry, fakeMessage('/checkin nosuch'), botCore);
  assert.equal(db.statements.filter((s) => /INSERT INTO lab_checkins/.test(s.sql)).length, 2);
  assert.match(String(api.sent().at(-1)?.text), /açık bir oturum yok|No open session/);
});

test('check-in: with no open session the command explains instead of guessing', async () => {
  const { core, api } = fakeCore();
  await handleMessage(bot.registry, fakeMessage('/checkin'), { ...core, bot });
  assert.match(String(api.sent()[0]?.text), /No session is open/);
});

// ---------- admin boundaries ----------

test('session: a non-admin cannot open a session; an id in ADMIN_CHAT_IDS can', async () => {
  const { core, api, db } = fakeCore();
  await handleMessage(bot.registry, fakeMessage('/session lab1 test'), { ...core, bot });
  assert.equal(db.statements.some((s) => /INSERT INTO lab_sessions/.test(s.sql)), false);
  assert.match(String(api.sent()[0]?.text), /admins/i);

  const owner = { ...core, bot, env: { ...core.env, ADMIN_CHAT_IDS: '42' } };
  await handleMessage(bot.registry, fakeMessage('/session lab1 Firewall temelleri'), owner);
  const ins = db.statements.find((s) => /INSERT INTO lab_sessions/.test(s.sql))!;
  assert.ok(ins);
  assert.equal(ins.binds[0], 'lab1');
  assert.equal(ins.binds[1], 'Firewall temelleri');
  assert.equal((ins.binds[3] as number) - (ins.binds[2] as number), 2 * 3_600); // open for two hours
  assert.match(String(api.sent().at(-1)?.text), /lab1/);
});

// ---------- session summary ----------

test('summary persists per-recipient claims and the 429 retry only sends to that recipient', async () => {
  const { db, sqlite } = sqliteD1();
  const sessionId = await seedSession(db, 'lab1');
  const { core, api } = fakeCore({ DB: db, ADMIN_CHAT_IDS: '42, 43, 42' });
  const attempts: number[] = [];
  const jobs: { input: { code: string; sessionId: string; recipientId?: number }; delay?: number }[] = [];
  const send = api.sendMessage.bind(api);
  api.sendMessage = async (args) => {
    const id = Number(args.chat_id);
    attempts.push(id);
    if (id === 43 && attempts.filter((value) => value === 43).length === 1) {
      throw new TelegramError('sendMessage', 429, 'Wait', 30);
    }
    return send(args);
  };
  const c: TaskContext = { ...core, task: { name: 'sendSessionSummary', enqueuedAt: 0, attempts: 0 },
    enqueue: async (_, input, options) => void jobs.push({ input: input as typeof jobs[number]['input'], delay: options?.delay }) };
  const input = { code: 'lab1', sessionId };
  const run = () => sendSessionSummary(input, c);
  await at(fixedNow, () => Promise.all([run(), run()]));
  assert.deepEqual(attempts, [42, 43]);
  assert.deepEqual(jobs, [{ input: { ...input, recipientId: 43 }, delay: 30 }]);
  const retry = () => sendSessionSummary(jobs[0]!.input, c);
  await at(fixedNow + 29, retry);
  assert.deepEqual(attempts, [42, 43]);
  await at(fixedNow + 30, () => Promise.all([retry(), retry(), run()]));
  assert.deepEqual(attempts, [42, 43, 43]);
  assert.deepEqual(api.sent().map((message) => message.chat_id), [42, 43]);
  assert.match(String(api.sent()[0]?.text), /Firewall basics/);
  sqlite.close();
});

// ---------- Mini App endpoints: initData identity ----------

test('Mini App endpoints: identity is the initData-verified user, never a value in the request body', async () => {
  const { core, db } = fakeCore();
  const lab1 = { code: 'lab1', title: 'Firewall temelleri', opens_at: 1, closes_at: 2 };
  const ectx = {
    ...withLabData(core, { lab1 }),
    bot,
    user: { id: 42, is_bot: false, first_name: 'Ada', language_code: 'tr' },
    via: 'miniapp',
    email: null,
  } as unknown as EndpointContext;

  const r = await checkinEndpoint({ code: 'lab1', user_id: 999 }, ectx); // 999 in the body must be ignored
  assert.equal(r.ok, true);
  assert.equal(db.statements.find((s) => /INSERT INTO lab_checkins/.test(s.sql))!.binds[0], 42);

  const qa = await quizAnswerEndpoint({ questionId: 'dmz-purpose', choice: 1, user_id: 999 }, ectx);
  assert.equal(qa.correct, true);
  assert.equal(db.statements.find((s) => /INSERT INTO lab_quiz_answers/.test(s.sql))!.binds[0], 42);

  const state = (await sessionState({}, ectx)) as {
    questions: { id: string; choices: string[] }[];
    quiz: { total: number; answered: number };
  };
  assert.equal(state.questions.length, QUIZ_QUESTIONS.length);
  // the correct answers never leave the server: only choice texts go to the client
  assert.ok(state.questions.every((q) => !('correct' in q) && q.choices.every((choice) => typeof choice === 'string')));
});

test('Mini App endpoints: a bad session code or quiz payload is rejected, nothing is recorded', async () => {
  const { core, db } = fakeCore();
  const ectx = {
    ...core,
    bot,
    user: { id: 42, is_bot: false, first_name: 'Ada', language_code: 'en' },
    via: 'miniapp',
    email: null,
  } as unknown as EndpointContext;
  await assert.rejects(checkinEndpoint({ code: 'not a valid code!' }, ectx), /Session code required/);
  await assert.rejects(quizAnswerEndpoint({ questionId: 'nope', choice: 0 }, ectx), /Invalid question/);
  assert.equal(db.statements.some((s) => /INSERT INTO lab_/.test(s.sql)), false);
});

// ---------- privacy proofs ----------

test('forget: deletes every user row the module stores', async () => {
  const db = fakeCore().db;
  await labBot.forget?.(db as unknown as D1Database, 42);
  const deletes = db.statements.filter((s) => /^DELETE FROM lab_/.test(s.sql));
  assert.deepEqual(deletes.map((s) => /lab_\w+/.exec(s.sql)![0]).sort(), ['lab_checkins', 'lab_quiz_answers', 'lab_reminders']);
  assert.ok(deletes.every((s) => s.binds[0] === 42));
});

test('cleanup removes expired sessions, their check-ins and their delivery records', async () => {
  const { db, sqlite } = sqliteD1();
  const sessionId = await seedSession(db, 'old', fixedNow - 91 * 86_400);
  sqlite.exec(`INSERT INTO lab_checkins VALUES (42, 'old', 1);
    INSERT INTO lab_summary_deliveries (session_id, recipient_id) VALUES ('${sessionId}', 43);
    INSERT INTO lab_reminders (user_id, chat_id, text, due_at, created_at, sent_at) VALUES (42, 42, 'Break', 1, 1, 1)`);
  await at(fixedNow, () => labBot.cleanup({ ...fakeCore({ DB: db }).core, bot }));
  for (const table of ['lab_sessions', 'lab_checkins', 'lab_summary_deliveries', 'lab_reminders']) {
    assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, 0);
  }
  sqlite.close();
});

test('forget confirmation reports rollback and clears only the caller’s counters after success', async () => {
  const { db, sqlite } = sqliteD1();
  const { core, api } = fakeCore({ DB: db });
  sqlite.exec(`INSERT INTO lab_quiz_answers VALUES (42, 'dmz-purpose', 1, 1);
    INSERT INTO lab_checkins VALUES (42, 'lab1', 1);
    INSERT INTO counters VALUES ('lab-app:42', 0, 1), ('warned:message:42', 0, 1), ('lab-app:43', 0, 1);
    CREATE TRIGGER reject_forget BEFORE DELETE ON lab_quiz_answers BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`);
  const confirm = () => handleCallbackQuery(bot.registry, fakeCallback('forget:yes'), { ...core, bot });
  await confirm();
  assert.match(String(api.sent('answerCallbackQuery').at(-1)?.text), /Could not delete/);
  assert.equal(api.sent('editMessageText').length, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lab_checkins').get()?.n, 1);

  sqlite.exec('DROP TRIGGER reject_forget');
  await confirm();
  assert.match(String(api.sent('editMessageText').at(-1)?.text), /Deleted/);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lab_quiz_answers').get()?.n, 0);
  assert.deepEqual(sqlite.prepare('SELECT key FROM counters').all().map((r: { key: string }) => r.key), ['lab-app:43']);
  sqlite.close();
});

test('Workers accepts dates, amounts and ordinary phrases, and explains private-data rejections', async () => {
  const { core, db, api } = fakeCore({ ADMIN_CHAT_IDS: '42' });
  const run = (text: string) => handleMessage(bot.registry, fakeMessage(text), { ...core, bot });
  const allowed = ['Lab 20261215', '10000000 TL bütçe', 'not 3 madde yaz', 'grade 10 students', '100/100 kapasiteli'];
  for (const [i, text] of allowed.entries()) {
    await run(`/session lab${i} ${text}`);
    await run(`/remind 09:3${i} ${text}`);
  }
  const rejected = [`ÖĞRENCİ no: ${'0'.repeat(8)}`, 'not: 85', 'grade=90'];
  for (const text of rejected) {
    await run(`/session blocked ${text}`);
    assert.match(String(api.sent().at(-1)?.text), /Remove student numbers or grades from the session title/);
    await run(`/remind 11:00 ${text}`);
    assert.match(String(api.sent().at(-1)?.text), /Remove student numbers or grades from the reminder text/);
  }
  const storedTexts = (table: string, index: number) => db.statements
    .filter(({ sql }) => sql.startsWith(`INSERT INTO ${table} `)).map(({ binds }) => binds[index]);
  assert.deepEqual(storedTexts('lab_sessions', 1), allowed);
  assert.deepEqual(storedTexts('lab_reminders', 2), allowed);
});

test('Workers rejects invalid TZ minutes before writing', async () => {
  const { core, db, api } = fakeCore();
  await handleMessage(bot.registry, fakeMessage('/tz +05:99'), { ...core, bot });
  assert.match(String(api.sent().at(-1)?.text), /Usage/);
  assert.equal(db.statements.some(({ sql }) => /INSERT INTO lab_|UPDATE users SET tz_offset/.test(sql)), false);
  await handleMessage(bot.registry, fakeMessage('/tz +05:59'), { ...core, bot });
  assert.equal(db.statements.find(({ sql }) => /UPDATE users SET tz_offset/.test(sql))?.binds[0], 359);
});

test('Workers Mini App shares a per-user quota and requires explicit selection and integer choices', async () => {
  const { db, sqlite } = sqliteD1();
  const { core } = fakeCore({ DB: db });
  const ctx = { ...core, bot, user: { id: 42, is_bot: false, first_name: 'Ada' }, via: 'miniapp', email: null } as EndpointContext;
  await seedSession(db, 'lab1', fixedNow + 60);
  await seedSession(db, 'lab2', fixedNow + 120);
  await at(fixedNow, async () => {
    await assert.rejects(checkinEndpoint({}, ctx), /Select an open session/);
    for (const choice of [null, '0', true, 0.5]) {
      await assert.rejects(quizAnswerEndpoint({ questionId: 'dmz-purpose', choice }, ctx), /Invalid question or choice/);
    }
    assert.equal((await checkinEndpoint({ code: 'lab2' }, ctx)).ok, true);
    for (let i = 0; i < 14; i++) await sessionState({}, ctx);
    await assert.rejects(checkinEndpoint({ code: 'lab1' }, ctx), /Too many requests/);
    const other = await sessionState({}, { ...ctx, user: { ...ctx.user, id: 43 } });
    assert.equal(other.sessions.length, 2);
  });
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lab_checkins').get()?.n, 1);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM lab_quiz_answers').get()?.n, 0);
  sqlite.close();
});
