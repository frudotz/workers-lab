/**
 * lab-session-manager (WRK-14, BGT207).
 *
 * Opt-in lab check-ins and a firewall-basics knowledge check, in chat and in a Mini App whose
 * identity is always the Telegram-signed initData (the engine verifies it; endpoints never read an
 * id from the request body), plus per-user time-zone-aware reminders and session summaries.
 *
 * Serverless shape:
 *   - D1: lab_sessions / lab_checkins / lab_quiz_answers / lab_reminders (migrations/0100_…)
 *   - ONE module cron "* * * * *" dispatches by time (reminders due this minute, summaries of
 *     sessions that just closed) — the bot stays at 2 of the account's 5 cron triggers
 *   - Queues: sendReminder / sendSessionSummary run at most once (claimed rows, max_retries: 0)
 *   - Mini App endpoints: sessionState / checkin / quizAnswer (POST /tg/api/:name)
 *
 * Privacy: no student numbers, no grades. Check-ins record a Telegram id + session code; the quiz
 * stores only the chosen option (the score is derived on read); /forget deletes every user row.
 */
import {
  defineEndpoint, defineModule, escapeHtml, formatLocalClock, formatOffset, formatUtcClock, guarded, HttpError, log, nowSec, rateLimit,
  ownerOnly, UserError,
  type BotContext, type CallbackHandler, type CommandHandler, type EndpointContext,
} from '@workers-lab/engine';
import { en, tr } from './locales';
import { forgetConfirmed, labDeletions } from './privacy';
import { hasStudentData } from './student-data';
import {
  QUIZ_QUESTIONS, choiceText, findQuestion, publicQuestions, questionText, scoreAnswers, type AnswerRow,
} from './quiz';
import {
  cancelReminder, createReminder, dispatchDueReminders, nextDueAt, parseLocalRemind, pendingReminders,
  sendReminder,
} from './reminders';
import {
  checkIn, checkedInCodes, closeSession, createSession, dispatchSessionSummaries, openSessions,
  parseNewSession, recentSessions, sendSessionSummary, sessionStats,
  SESSION_CLOSE_RE, SESSION_CODE_RE, SESSION_DURATION_SEC, summaryText,
} from './sessions';

// ---------- quiz ----------

async function answeredRows(db: D1Database, userId: number): Promise<AnswerRow[]> {
  const { results } = await db
    .prepare('SELECT question_id, choice FROM lab_quiz_answers WHERE user_id = ?')
    .bind(userId)
    .all<AnswerRow>();
  return results;
}

/** First answer wins: the INSERT is a no-op on conflict, returning null when the question was answered. */
async function recordAnswer(db: D1Database, userId: number, questionId: string, choice: number): Promise<number | null> {
  const row = await db
    .prepare('INSERT INTO lab_quiz_answers (user_id, question_id, choice, answered_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING choice')
    .bind(userId, questionId, choice, nowSec())
    .first<{ choice: number }>();
  return row?.choice ?? null;
}

const questionMessage = (locale: string, idx: number, progress: string) => {
  const q = QUIZ_QUESTIONS[idx]!;
  return `<b>${progress}</b>\n${questionText(locale, q)}`;
};

const quizRows = (locale: string, idx: number) =>
  QUIZ_QUESTIONS[idx]!.choices.map((_, i) => [{ text: choiceText(locale, QUIZ_QUESTIONS[idx]!, i), data: `quiz:${QUIZ_QUESTIONS[idx]!.id}:${i}` }]);

const quizCommand: CommandHandler = async (c) => {
  if (!c.userId) return;
  const rows = await answeredRows(c.env.DB, c.userId);
  const score = scoreAnswers(rows);
  const done = new Set(rows.map((r) => r.question_id));
  const next = QUIZ_QUESTIONS.findIndex((q) => !done.has(q.id));
  if (next === -1) return c.reply(c.t('quiz_all_done', { correct: score.correct, total: score.total }));
  const progress = c.t('quiz_progress', { n: next + 1, total: QUIZ_QUESTIONS.length });
  return c.replyWithKeyboard(`${c.t('quiz_lead')}\n\n${questionMessage(c.locale, next, progress)}`, quizRows(c.locale, next));
};

/** quiz:<questionId>:<choice> — malformed data is refused (fail closed), never recorded. */
const quizCallback: CallbackHandler = async (c, { rest }) => {
  if (!c.userId) return c.answer();
  const [qid = '', raw = '', extra] = rest.split(':');
  const q = findQuestion(qid);
  const choice = Number(raw);
  if (!q || extra !== undefined || !/^\d$/.test(raw) || choice >= q.choices.length) {
    return c.answer(c.t('quiz_bad'), { show_alert: true });
  }
  const first = await recordAnswer(c.env.DB, c.userId, q.id, choice);
  const rows = await answeredRows(c.env.DB, c.userId);
  const score = scoreAnswers(rows);
  await c.answer(first === null ? c.t('quiz_already') : choice === q.correct ? '✅' : '❌');
  const verdict = first === null ? '' : choice === q.correct
    ? `✅ <b>${c.t('quiz_correct')}</b>\n`
    : `❌ <b>${c.t('quiz_wrong', { answer: choiceText(c.locale, q, q.correct) })}</b>\n`;
  const done = new Set(rows.map((r) => r.question_id));
  const next = QUIZ_QUESTIONS.findIndex((q2) => !done.has(q2.id));
  if (next === -1) return c.edit(`${verdict}${c.t('quiz_done', { correct: score.correct, total: score.total })}`);
  const progress = c.t('quiz_progress', { n: next + 1, total: QUIZ_QUESTIONS.length });
  return c.edit(`${verdict}${questionMessage(c.locale, next, progress)}`, { rows: quizRows(c.locale, next) });
};

// ---------- check-in ----------

async function resolveCheckinCode(db: D1Database, raw: string): Promise<string | null> {
  const code = raw.trim().split(/\s+/)[0]!.toLowerCase();
  if (code) return code;
  const open = await openSessions(db, nowSec(), 5);
  return open.length === 1 ? open[0]!.code : null; // 0 or >1 open sessions: the caller explains
}

const checkinCommand: CommandHandler = async (c, cmd) => {
  if (!c.userId) return;
  const code = await resolveCheckinCode(c.env.DB, cmd.args);
  if (!code) {
    const open = await openSessions(c.env.DB, nowSec(), 5);
    return c.reply(!open.length ? c.t('sess_none_open') : c.t('checkin_ambiguous'));
  }
  if (!SESSION_CODE_RE.test(code)) throw new UserError(c.t('checkin_usage'));
  const res = await checkIn(c.env.DB, c.userId, code);
  if (!res) throw new UserError(c.t('checkin_not_open')); // unknown code and closed window look the same
  const title = escapeHtml(res.session.title);
  return c.reply(res.already ? c.t('checkin_again', { title }) : c.t('checkin_ok', { title }));
};

// ---------- reminders (TZ-aware, one cron) ----------

const remindCommand: CommandHandler = async (c, cmd) => {
  if (!c.userId || c.chatId === null) return c.reply(c.t('remind_usage'));
  const p = parseLocalRemind(cmd.args);
  if (!p) return c.reply(c.t('remind_usage'));
  if (hasStudentData(p.text)) throw new UserError(c.t('remind_student_data'));
  const tz = c.user?.tz_offset ?? 0; // set by the engine's /tz, minutes east of UTC
  const dueAt = nextDueAt(nowSec(), tz, p.hour, p.minute);
  await createReminder(c.env.DB, { userId: c.userId, chatId: c.chatId, text: p.text, dueAt });
  return c.reply(`${c.t('remind_ok')} <i>${formatLocalClock(dueAt, tz)}</i>`);
};

const remindersCommand: CommandHandler = async (c) => {
  if (!c.userId) return;
  const rows = await pendingReminders(c.env.DB, c.userId);
  if (!rows.length) return c.reply(c.t('reminders_none'));
  const tz = c.user?.tz_offset ?? 0;
  const lines = rows.map((r) => `• <code>${formatLocalClock(r.due_at, tz)}</code> — ${escapeHtml(r.text)}`);
  const buttons = rows.map((r) => [{ text: `🗑 ${r.id}`, data: `rem:${r.id}` }]);
  return c.replyWithKeyboard(`${c.t('reminders_title')}\n${lines.join('\n')}`, buttons);
};

/** rem:<id> — the DELETE is filtered by user_id, so only the owner's row can go. */
const remCancelCallback: CallbackHandler = async (c, { rest }) => {
  if (!c.userId) return c.answer();
  const id = Number(rest);
  if (!Number.isInteger(id) || id <= 0) return c.answer(c.t('rem_gone'), { show_alert: true });
  const ok = await cancelReminder(c.env.DB, c.userId, id);
  await c.answer(ok ? c.t('rem_canceled') : c.t('rem_gone'));
  return c.edit(ok ? c.t('rem_canceled') : c.t('rem_gone'), { rows: [] });
};

// ---------- sessions (admin) ----------

const sessionCommand: CommandHandler = async (c, cmd) => {
  const args = cmd.args.trim();
  const closeM = SESSION_CLOSE_RE.exec(args);
  if (closeM) {
    const row = await closeSession(c.env.DB, closeM[1]!.toLowerCase());
    if (!row) throw new UserError(c.t('sess_not_found'));
    return c.reply(c.t('session_closed', { title: escapeHtml(row.title) }));
  }
  const p = parseNewSession(args);
  if (!p) return c.reply(c.t('session_usage'));
  if (hasStudentData(p.title)) throw new UserError(c.t('session_student_data'));
  const now = nowSec();
  try {
    await createSession(c.env.DB, { ...p, opensAt: now, closesAt: now + SESSION_DURATION_SEC });
  } catch (e) {
    if (String(e).includes('session-exists')) throw new UserError(c.t('session_exists'));
    throw e;
  }
  return c.reply(c.t('session_ok', {
    title: escapeHtml(p.title),
    code: escapeHtml(p.code),
    closes: formatUtcClock(now + SESSION_DURATION_SEC),
  }));
};

const sessionsCommand: CommandHandler = async (c) => {
  const rows = await recentSessions(c.env.DB, 5);
  if (!rows.length) return c.reply(c.t('sessions_none'));
  const now = nowSec();
  const lines = rows.map((s) => {
    const open = s.opens_at <= now && s.closes_at > now ? '🟢' : '⚪️';
    return `${open} <code>${escapeHtml(s.code)}</code> — ${escapeHtml(s.title)} (${formatUtcClock(s.opens_at)} → ${formatUtcClock(s.closes_at)})`;
  });
  return c.reply(`${c.t('sessions_title')}\n${lines.join('\n')}`);
};

const summaryCommand: CommandHandler = async (c, cmd) => {
  const code = cmd.args.trim().toLowerCase();
  if (!SESSION_CODE_RE.test(code)) return c.reply(c.t('summary_usage'));
  const stats = await sessionStats(c.env.DB, code);
  if (!stats) throw new UserError(c.t('sess_not_found'));
  return c.reply(summaryText(c.locale, stats));
};

// ---------- the single cron ----------

/** Every minute: dispatch reminders due within the next minute and summaries of just-closed sessions. */
export async function minuteSweep(c: BotContext): Promise<void> {
  try {
    await dispatchDueReminders(c);
  } catch {
    log('warn', 'Lab reminder dispatch failed');
  }
  await dispatchSessionSummaries(c);
}

// ---------- Mini App endpoints (identity = verified initData, never the request body) ----------

async function limitMiniApp(c: EndpointContext): Promise<void> {
  if (!await rateLimit(c.env.DB, `lab-app:${c.user.id}`, 20, 60)) {
    throw new HttpError(429, 'Too many requests. Please wait a minute.', { 'retry-after': '60' });
  }
}

export const sessionState = defineEndpoint('sessionState', async (_input: Record<string, unknown>, c: EndpointContext) => {
  await limitMiniApp(c);
  const now = nowSec();
  const sessions = await openSessions(c.env.DB, now, 5);
  const rows = await answeredRows(c.env.DB, c.user.id);
  const locale = c.user.language_code?.startsWith('tr') ? 'tr' : 'en';
  return {
    sessions: sessions.map((s) => ({ code: s.code, title: s.title, closesAt: s.closes_at })),
    checkedIn: await checkedInCodes(c.env.DB, c.user.id),
    quiz: { ...scoreAnswers(rows), answeredIds: rows.map((r) => r.question_id) },
    questions: publicQuestions(locale),
  };
});

export const checkinEndpoint = defineEndpoint('checkin', async (input: Record<string, unknown>, c: EndpointContext) => {
  await limitMiniApp(c);
  if (input.code !== undefined && typeof input.code !== 'string') throw new HttpError(400, 'Session code required.');
  let code = input.code?.trim().toLowerCase() ?? '';
  if (!code) {
    const open = await openSessions(c.env.DB, nowSec(), 2);
    if (open.length !== 1) throw new HttpError(400, 'Select an open session explicitly.');
    code = open[0]!.code;
  }
  if (!SESSION_CODE_RE.test(code)) throw new HttpError(400, 'Session code required.');
  const res = await checkIn(c.env.DB, c.user.id, code);
  if (!res) throw new HttpError(400, 'No open session with that code.');
  return {
    ok: true,
    already: res.already,
    session: { code: res.session.code, title: res.session.title, closesAt: res.session.closes_at },
  };
});

export const quizAnswerEndpoint = defineEndpoint('quizAnswer', async (input: Record<string, unknown>, c: EndpointContext) => {
  await limitMiniApp(c);
  const q = typeof input.questionId === 'string' ? findQuestion(input.questionId) : undefined;
  const choice = input.choice;
  if (!q || typeof choice !== 'number' || !Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) {
    throw new HttpError(400, 'Invalid question or choice.');
  }
  const first = await recordAnswer(c.env.DB, c.user.id, q.id, choice); // c.user.id, not input
  const score = scoreAnswers(await answeredRows(c.env.DB, c.user.id));
  return { first: first !== null, ...score, correct: first !== null ? choice === q.correct : null };
});

// ---------- the module ----------

export default defineModule({
  name: 'lab-session-manager',
  commands: [
    { command: 'checkin', description: { tr: 'Lab oturumuna giriş: /checkin kod', en: 'Check in to a lab session: /checkin code' } },
    { command: 'quiz', description: { tr: 'Bilgi kontrolü (3 soru)', en: 'Knowledge check (3 questions)' } },
    { command: 'remind', description: { tr: 'Yerel saatte hatırlat: /remind 09:30 çay', en: 'Remind at a local time: /remind 09:30 tea' } },
    { command: 'reminders', description: { tr: 'Bekleyen hatırlatıcılar', en: 'Pending reminders' } },
    { command: 'sessions', description: { tr: 'Lab oturumlarını listele', en: 'List lab sessions' } },
    { command: 'session', description: { tr: 'Oturum aç/kapat (yönetici)', en: 'Open/close a session (admin)' }, admin: true },
    { command: 'summary', description: { tr: 'Oturum özeti (yönetici)', en: 'Session summary (admin)' }, admin: true },
  ],
  locales: { tr, en },
  register(r) {
    // The engine supplies /tz and the /forget prompt. Guard the former and own the delete confirmation.
    const engineTz = r.getCommand('tz');
    if (engineTz) r.onCommand('tz', async (c, cmd) => {
      const minutes = /^(?:utc|gmt)?\s*[+-]\s*\d{1,2}:?(\d{2})$/i.exec(cmd.args.trim())?.[1];
      if (minutes && Number(minutes) > 59) {
        return c.reply(escapeHtml(c.t('tz_usage', { current: formatOffset(c.user?.tz_offset ?? 0) })));
      }
      return engineTz(c, cmd);
    });
    r.onCallback('forget:yes', forgetConfirmed)
      .onCommand('checkin', checkinCommand)
      .onCommand('quiz', quizCommand)
      .onCommand('remind', remindCommand)
      .onCommand('reminders', remindersCommand)
      .onCommand('sessions', sessionsCommand)
      .onCommand('session', guarded(ownerOnly(), sessionCommand))
      .onCommand('summary', guarded(ownerOnly(), summaryCommand))
      .onCallbackPrefix('quiz:', quizCallback)
      .onCallbackPrefix('rem:', remCancelCallback);
  },
  schedules: { '* * * * *': minuteSweep },
  tasks: { sendReminder, sendSessionSummary },
  endpoints: { sessionState, checkin: checkinEndpoint, quizAnswer: quizAnswerEndpoint },
  privacy: {
    tr: 'Lab girişlerin (oturum kodu + saat), bilgi kontrolü cevapların (yalnızca seçtiğin şık; puan veya not tutulmaz) ve hatırlatıcı metinlerin. /forget bu üç tablodaki tüm satırlarını siler.',
    en: 'Your lab check-ins (session code + time), knowledge-check answers (only the option you chose; no score or grade is kept) and your reminder texts. /forget deletes all of your rows in those three tables.',
  },
  async forget(db, userId) {
    await db.batch(labDeletions(db, userId));
  },
  async cleanup(c) {
    const now = nowSec();
    const rem = await c.env.DB.prepare('DELETE FROM lab_reminders WHERE sent_at IS NOT NULL AND sent_at < ?').bind(now - 30 * 86_400).run();
    const cutoff = now - 90 * 86_400;
    const [, old] = await c.env.DB.batch([
      c.env.DB.prepare('DELETE FROM lab_checkins WHERE session_code IN (SELECT code FROM lab_sessions WHERE closes_at < ?)').bind(cutoff),
      c.env.DB.prepare('DELETE FROM lab_sessions WHERE closes_at < ?').bind(cutoff),
    ]);
    return { reminders: rem.meta.changes, sessions: old?.meta.changes ?? 0 };
  },
});
