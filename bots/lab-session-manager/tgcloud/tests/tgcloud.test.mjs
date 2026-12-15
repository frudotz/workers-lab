import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { db, kv, queued, reset, sent } from '../../../../workers-engine-tgcloud/testing/register.mjs';

const { bot } = await import('../tgcloud/lib/config.js');
const { QUESTIONS } = await import('../tgcloud/lib/quiz.js');
const { formatLocalClock, nextDueAt, parseOffset } = await import('../tgcloud/lib/tz.js');
const {
  labCheckins, labQuizAnswers, labReminders, labSettings, labSessions, labSummaries,
} = await import('../tgcloud/schema.js');
const { default: sweep } = await import('../tgcloud/tasks/sweep.js');
const { default: sendReminder } = await import('../tgcloud/tasks/sendReminder.js');
const { default: sendSummary } = await import('../tgcloud/tasks/sendSummary.js');
const { default: sessionState } = await import('../tgcloud/endpoints/sessionState.js');
const { default: checkinEndpoint } = await import('../tgcloud/endpoints/checkin.js');
const { default: quizAnswerEndpoint } = await import('../tgcloud/endpoints/quizAnswer.js');

beforeEach(reset);

const msg = (text, id = 42) => ({ text, from: { id, first_name: 'Ada' }, chat: { id, type: 'private' } });
const cb = (data, id = 42) => ({ id: 'q1', data, from: { id }, message: { chat: { id, type: 'private' } } });
const rows = async (t) => db.select().from(t).all();

// ---------- time zones: schedules are UTC, conversion happens in code ----------

test('tz: the same local 09:30 is a different UTC instant in every time zone', () => {
  const now = 1_800_000_000; // 08:00:00 UTC exactly
  assert.equal(nextDueAt(now, 180, 9, 30), now + 81_000); // UTC+3 → 06:30 UTC next day
  assert.equal(nextDueAt(now, -300, 9, 30), now + 23_400); // UTC-5 → 14:30 UTC today
  assert.equal(nextDueAt(now, 330, 9, 30), now + 72_000); // UTC+05:30 → 04:00 UTC next day
  assert.equal(nextDueAt(now, 0, 8, 0), now + 86_400); // already past locally → tomorrow
  assert.equal(parseOffset('+3'), 180);
  assert.equal(parseOffset('-5'), -300);
  assert.equal(parseOffset('+05:30'), 330);
  assert.equal(parseOffset('istanbul'), null);
  assert.equal(formatLocalClock(now + 81_000, 180).includes('09:30'), true);
});

test('remind: /tz sets the zone, /remind stores the UTC due time and queues a precise task', async () => {
  const real = Date.now;
  Date.now = () => 1_800_000_000_000;
  try {
    await bot.message(msg('/tz +3'));
    await bot.message(msg('/remind 09:30 çay'));
  } finally {
    Date.now = real;
  }
  assert.equal((await rows(labSettings))[0].tzOffset, 180);
  const reminders = await rows(labReminders);
  assert.equal(reminders.length, 1);
  assert.equal(reminders[0].text, 'çay');
  assert.equal(reminders[0].dueAt, 1_800_000_000 + 81_000); // 09:30 UTC+3 = 06:30 UTC
  assert.deepEqual(queued, [{ name: 'sendReminder', input: { id: reminders[0].id }, options: { delay: 81_000 } }]);
  assert.match(sent().at(-1).text, /09:30 \(UTC\+3\)/);
});

test('remind: bad input is refused with a usage message', async () => {
  await bot.message(msg('/remind 10m çay')); // relative times are the Workers engine's
  await bot.message(msg('/remind 24:00 gece'));
  await bot.message(msg('/remind 09:30')); // no text
  assert.equal(await db.$count(labReminders), 0);
  assert.equal(queued.length, 0);
  assert.match(sent().at(-1).text, /Usage: \/remind/);
});

// ---------- sendReminder: at most once, escaped ----------

test('sendReminder: sends the text escaped, deletes the row, and a rerun does nothing', async () => {
  await db.insert(labReminders).values({ id: 'r1', userId: 42, chatId: 42, text: '<b>çay</b>', dueAt: 1, createdAt: 1 }).run();
  await sendReminder({ id: 'r1' });
  assert.equal(sent()[0].text, '⏰ &lt;b&gt;çay&lt;/b&gt;'); // user text is data, never markup
  assert.equal(await db.$count(labReminders), 0);

  await sendReminder({ id: 'r1' }); // row gone (delivered or canceled): silent
  assert.equal(sent().length, 1);
});

// ---------- quiz ----------

test('quiz: the command asks, the callback records the first answer, malformed and replayed data are refused', async () => {
  await bot.message(msg('/quiz'));
  const first = sent()[0];
  assert.match(first.text, /Question 1\/3/);
  assert.equal(first.reply_markup.inline_keyboard.length, QUESTIONS[0].choices.length);
  const data = first.reply_markup.inline_keyboard[QUESTIONS[0].correct][0].callback_data;

  await bot.callbackQuery(cb(data));
  let answers = await rows(labQuizAnswers);
  assert.equal(answers.length, 1);
  assert.deepEqual([answers[0].userId, answers[0].questionId, answers[0].choice], [42, 'fw-default-policy', QUESTIONS[0].correct]);
  assert.match(sent().at(-1).text, /Question 2\/3/);

  await bot.callbackQuery(cb('quiz:nope:99')); // malformed: fail closed
  assert.equal((await rows(labQuizAnswers)).length, 1);
  assert.match(sent().at(-1).text, /Invalid choice/);

  await bot.callbackQuery(cb(data)); // replay: first answer wins, no second row
  answers = await rows(labQuizAnswers);
  assert.equal(answers.length, 1);
});

// ---------- check-in and admin boundaries ----------

test('checkin: an open session records the opting-in user; unknown codes are refused', async () => {
  await kv.set('admin:ids', [42]);
  await bot.message(msg('/session lab1 Firewall basics'));
  assert.equal(await db.$count(labSessions), 1);

  await bot.message(msg('/checkin lab1'));
  let checkins = await rows(labCheckins);
  assert.equal(checkins.length, 1);
  assert.deepEqual([checkins[0].userId, checkins[0].sessionCode], [42, 'lab1']);
  assert.match(sent().at(-1).text, /Checked in/);

  await bot.message(msg('/checkin lab1')); // again: one row, a friendly reply
  checkins = await rows(labCheckins);
  assert.equal(checkins.length, 1);
  assert.match(sent().at(-1).text, /already checked in/);

  await bot.message(msg('/checkin nosuch')); // unknown code: fail closed
  assert.equal((await rows(labCheckins)).length, 1);
  assert.match(sent().at(-1).text, /No open session/);
});

test('session: a non-admin cannot open one; duplicate codes are refused', async () => {
  await bot.message(msg('/session lab1 test'));
  assert.equal(sent()[0].text, 'Admins only.');
  assert.equal(await db.$count(labSessions), 0);

  await kv.set('admin:ids', [42]);
  await bot.message(msg('/session lab1 Firewall basics'));
  assert.equal(await db.$count(labSessions), 1);
  await bot.message(msg('/session lab1 another'));
  assert.equal(await db.$count(labSessions), 1);
  assert.match(sent().at(-1).text, /already exists/);
});

// ---------- the scheduled sweep ----------

test('sweep: re-enqueues overdue reminders only, and queues summaries for closed unsummarized sessions', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(labReminders).values([
    { id: 'late', userId: 1, chatId: 1, text: 'a', dueAt: now - 600, createdAt: now },
    { id: 'soon', userId: 1, chatId: 1, text: 'b', dueAt: now + 600, createdAt: now },
  ]).run();
  await db.insert(labSessions).values([
    { code: 'old', title: 'T', opensAt: now - 100, closesAt: now - 50, createdAt: now },
    { code: 'done', title: 'T', opensAt: now - 100, closesAt: now - 50, createdAt: now },
    { code: 'open', title: 'T', opensAt: now - 10, closesAt: now + 3600, createdAt: now },
  ]).run();
  await db.insert(labSummaries).values({ code: 'done', sentAt: now }).run();

  await sweep();
  assert.deepEqual(queued, [
    { name: 'sendReminder', input: { id: 'late' }, options: undefined },
    { name: 'sendSummary', input: { code: 'old' }, options: undefined },
  ]);
});

test('sweep: retention removes sessions closed more than 90 days ago, with their check-ins', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(labSessions).values([
    { code: 'ancient', title: 'T', opensAt: now - 100 * 86_400, closesAt: now - 91 * 86_400, createdAt: now },
    { code: 'recent', title: 'T', opensAt: now - 100, closesAt: now - 50, createdAt: now },
  ]).run();
  await db.insert(labCheckins).values([
    { userId: 1, sessionCode: 'ancient', checkedInAt: now },
    { userId: 2, sessionCode: 'recent', checkedInAt: now },
  ]).run();

  await sweep();
  assert.deepEqual((await rows(labSessions)).map((s) => s.code), ['recent']);
  assert.deepEqual((await rows(labCheckins)).map((c) => c.sessionCode), ['recent']);
});

test('sendSummary: sends the counts to the admins and logs it once', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(labSessions).values({ code: 'lab1', title: 'Firewall basics', opensAt: now - 100, closesAt: now - 10, createdAt: now }).run();
  await db.insert(labCheckins).values([
    { userId: 1, sessionCode: 'lab1', checkedInAt: now },
    { userId: 2, sessionCode: 'lab1', checkedInAt: now },
  ]).run();
  await db.insert(labQuizAnswers).values({ userId: 1, questionId: 'dmz-purpose', choice: 1, answeredAt: now }).run();
  await kv.set('admin:ids', [7, 8]);

  await sendSummary({ code: 'lab1' });
  assert.deepEqual(sent().map((m) => m.chat_id), [7, 8]);
  assert.match(sent()[0].text, /2/); // two check-ins, counts only
  assert.equal(await db.$count(labSummaries), 1);

  await sendSummary({ code: 'lab1' }); // logged already: silent
  assert.equal(sent().length, 2);
});

// ---------- /forget: confirmation button, every user row ----------

test('forget: the confirmation button deletes every user row, shared sessions stay', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(labSessions).values({ code: 'lab1', title: 'T', opensAt: now, closesAt: now + 3600, createdAt: now }).run();
  await db.insert(labCheckins).values({ userId: 42, sessionCode: 'lab1', checkedInAt: now }).run();
  await db.insert(labQuizAnswers).values({ userId: 42, questionId: 'dmz-purpose', choice: 1, answeredAt: now }).run();
  await db.insert(labReminders).values({ id: 'r', userId: 42, chatId: 42, text: 't', dueAt: now, createdAt: now }).run();
  await db.insert(labSettings).values({ userId: 42, tzOffset: 180, updatedAt: now }).run();

  await bot.message(msg('/forget'));
  assert.match(sent()[0].text, /delete/i); // asks first: nothing is gone yet
  assert.equal(await db.$count(labCheckins), 1);

  await bot.callbackQuery({ id: 'q', data: 'forget:confirm', from: { id: 42 } });
  assert.equal(await db.$count(labCheckins), 0);
  assert.equal(await db.$count(labQuizAnswers), 0);
  assert.equal(await db.$count(labReminders), 0);
  assert.equal(await db.$count(labSettings), 0);
  assert.equal(await db.$count(labSessions), 1); // shared session content is not personal data
});

// ---------- Mini App endpoints: platform-verified identity ----------

test('endpoints: identity is the initData user the platform verified, never the request body', async () => {
  const now = Math.floor(Date.now() / 1000);
  await db.insert(labSessions).values({ code: 'lab1', title: 'Firewall basics', opensAt: now - 10, closesAt: now + 3600, createdAt: now }).run();
  const ctx = { initData: { user: { id: 42, language_code: 'tr' } } };

  const r = await checkinEndpoint({ code: 'lab1', user_id: 999 }, ctx); // 999 in the body is ignored
  assert.equal(r.ok, true);
  assert.equal((await rows(labCheckins))[0].userId, 42);

  const qa = await quizAnswerEndpoint({ questionId: 'dmz-purpose', choice: 1, user_id: 999 }, ctx);
  assert.equal(qa.correct, true);
  assert.equal((await rows(labQuizAnswers))[0].userId, 42);

  const state = await sessionState({}, ctx);
  assert.equal(state.questions.length, QUESTIONS.length);
  assert.equal(JSON.stringify(state.questions).includes('correct'), false); // the answer key never leaves the server
  assert.ok(state.checkedIn.includes('lab1'));

  await assert.rejects(() => quizAnswerEndpoint({ questionId: 'x', choice: 0 }, ctx), /Invalid question/);
  await assert.rejects(() => checkinEndpoint({ code: 'not a code!' }, ctx), /Session code required/);
});

// ---------- privacy proof: no student numbers, no grades ----------

test('privacy proof: no student numbers and no grade-like column on either platform', () => {
  const cols = (t) => Object.keys(t).filter((k) => k !== '_name').sort();
  assert.deepEqual(cols(labQuizAnswers), ['answeredAt', 'choice', 'questionId', 'userId']);
  for (const t of [labCheckins, labQuizAnswers, labReminders, labSettings]) {
    assert.doesNotMatch(cols(t).join(','), /student|grade|score|puan|nota/i);
  }
  // the Workers half's migration, comments stripped (they explain the privacy design)
  const sql = readFileSync(new URL('../../workers/migrations/0100_lab_session_manager.sql', import.meta.url), 'utf8')
    .replace(/--[^\n]*/g, '');
  assert.doesNotMatch(sql, /student|öğrenci|ogrenci|grade|score|puan|nota/i);
  assert.match(sql, /lab_quiz_answers \([\s\S]*?choice\s+INTEGER/);
});
