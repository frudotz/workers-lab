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
import { sendSessionSummary, type SessionRow } from '../sessions';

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
      if (/FROM lab_sessions/.test(sql) && sql.includes('WHERE code = ?')) {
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

test('the single minute cron dispatches both due reminders and closed-session summaries', async () => {
  const now = 1_800_000_000;
  const enqueued: { name: string; input: unknown; delay?: number }[] = [];
  const c = {
    env: {
      DB: {
        prepare: (sql: string) => ({
          bind: () => ({
            all: async () => ({
              results: /UPDATE lab_reminders/.test(sql)
                ? [{ id: 7, due_at: now + 30 }, { id: 8, due_at: now + 45 }]
                : /FROM lab_sessions/.test(sql)
                  ? [{ code: 'lab1' }]
                  : [],
            }),
          }),
        }),
      },
    },
    enqueue: async (name: string, input: unknown, opts?: { delay?: number }) => void enqueued.push({ name, input, delay: opts?.delay }),
  } as unknown as BotContext;
  await at(now, () => minuteSweep(c));
  assert.deepEqual(enqueued, [
    { name: 'sendReminder', input: { reminderId: 7 }, delay: 30 },
    { name: 'sendReminder', input: { reminderId: 8 }, delay: 45 },
    { name: 'sendSessionSummary', input: { code: 'lab1' }, delay: undefined },
  ]);
});

test('reminders: the sweep claims only what is due within the minute (not sent, not queued)', async () => {
  const seen: string[] = [];
  const c = {
    env: {
      DB: {
        prepare: (sql: string) => ({
          bind: () => ({
            all: async () => {
              seen.push(sql);
              return { results: [] };
            },
          }),
        }),
      },
    },
    enqueue: async () => {},
  } as unknown as BotContext;
  await at(1_800_000_000, () => dispatchDueReminders(c));
  assert.ok(seen[0]!.includes('sent_at IS NULL AND queued_at IS NULL AND due_at <= ?'));
  assert.ok(seen[0]!.includes('LIMIT 100'));
});

// ---------- the sendReminder task: at most once ----------

test('sendReminder: claims, sends, and a second run for the same id cannot send again', async () => {
  let row: unknown = { user_id: 42, chat_id: 42, text: 'çay' };
  const sent: number[] = [];
  const c = {
    task: { name: 'sendReminder', enqueuedAt: 0, attempts: 0 },
    env: { DB: { prepare: () => ({ bind: () => ({ first: async () => { const r = row; row = null; return r; } }) }) } },
    api: { sendMessage: async (p: { chat_id: number }) => void sent.push(p.chat_id) },
    enqueue: async () => {},
  } as unknown as TaskContext;
  await sendReminder({ reminderId: 1 }, c);
  await sendReminder({ reminderId: 1 }, c);
  assert.deepEqual(sent, [42]);
});

test('sendReminder: flood control unclaims the row and re-queues after the wait', async () => {
  let row: unknown = { user_id: 42, chat_id: 42, text: 'çay' };
  const unclaimed: unknown[][] = [];
  const enqueued: { name: string; input: unknown; delay?: number }[] = [];
  let refused = false;
  const c = {
    task: { name: 'sendReminder', enqueuedAt: 0, attempts: 0 },
    env: {
      DB: {
        prepare: (sql: string) =>
          /SET sent_at = \? WHERE id = \? AND sent_at IS NULL RETURNING/.test(sql)
            ? { bind: () => ({ first: async () => { const r = row; row = null; return r; } }) }
            : { bind: (...b: unknown[]) => ({ run: async () => void unclaimed.push(b) }) }, // the unclaim UPDATE
      },
    },
    api: {
      sendMessage: async () => {
        if (!refused) {
          refused = true;
          throw new TelegramError('sendMessage', 429, 'Too Many Requests', 7);
        }
      },
    },
    enqueue: async (name: string, input: unknown, opts?: { delay?: number }) => void enqueued.push({ name, input, delay: opts?.delay }),
  } as unknown as TaskContext;
  await sendReminder({ reminderId: 1 }, c);
  assert.deepEqual(enqueued, [{ name: 'sendReminder', input: { reminderId: 1 }, delay: 7 }]);
  assert.deepEqual(unclaimed, [[1]]); // sent_at cleared again, so the sweep can re-claim it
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

test('summary: the task claims a closed session once and sends the counts to every owner', async () => {
  let claimed = true;
  const sent: { chat_id: number; text: string }[] = [];
  const c = {
    task: { name: 'sendSessionSummary', enqueuedAt: 0, attempts: 0 },
    env: {
      ADMIN_CHAT_IDS: '42, 43',
      DB: {
        prepare: (sql: string) => {
          const first = async (...b: unknown[]) => {
            if (sql.includes('summary_sent_at IS NULL RETURNING')) return claimed ? ((claimed = false), { code: b[1] }) : null;
            if (sql.includes('FROM lab_sessions WHERE code = ?')) return { code: 'lab1', title: 'Firewall temelleri', opens_at: 1, closes_at: 2 };
            if (sql.includes('COUNT(*) AS n')) return { n: 3 };
            if (sql.includes('COUNT(DISTINCT user_id)')) return { n: 2 };
            return null;
          };
          return { bind: (...b: unknown[]) => ({ first: () => first(...b) }), first: () => first() };
        },
      },
    },
    api: { sendMessage: async (p: { chat_id: number; text: string }) => void sent.push(p) },
    enqueue: async () => {},
  } as unknown as TaskContext;
  await sendSessionSummary({ code: 'lab1' }, c);
  await sendSessionSummary({ code: 'lab1' }, c); // claimed already: silent
  assert.deepEqual(sent.map((s) => s.chat_id), [42, 43]);
  assert.match(sent[0]!.text, /3/);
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

test('cleanup: retention clears sent reminders and long-closed sessions', async () => {
  const { core, db } = fakeCore();
  await labBot.cleanup?.({ ...core, bot });
  const deletes = db.statements.filter((s) => /^DELETE FROM lab_/.test(s.sql));
  assert.deepEqual(deletes.map((s) => /lab_\w+/.exec(s.sql)![0]).sort(), ['lab_reminders', 'lab_sessions']);
  const now = Date.now() / 1000;
  assert.ok(deletes.every((s) => typeof s.binds[0] === 'number' && (s.binds[0] as number) < now)); // a timestamp in the past
  assert.ok((deletes.find((s) => /lab_sessions/.test(s.sql))!.binds[0] as number) < (deletes.find((s) => /lab_reminders/.test(s.sql))!.binds[0] as number)); // sessions kept longer
});
