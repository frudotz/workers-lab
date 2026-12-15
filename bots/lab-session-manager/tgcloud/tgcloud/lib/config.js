/**
 * Lab Session Manager on Telegram Serverless (WRK-14, tgcloud half).
 *
 * Same core commands as the Cloudflare Workers half — /checkin, /quiz, /remind, /reminders, /tz,
 * /app plus the admin /session, /sessions, /summary — with /privacy and /forget provided by the
 * shared library. Reminder delivery: /remind converts the user's local time to a UTC due time and
 * queues a precise delayed task (≤24 h ahead, the platform's cap); the scheduled sweep
 * (tasks/sweep.js, every 5 minutes, UTC) backstops everything else. No per-request KV writes: the rate
 * limit rides on the atomic cache.incr and kv only keeps the admin ids and the app URL, both written
 * by the owner-run setup task.
 */
import { db, kv, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { labCheckins, labQuizAnswers, labReminders, labSettings } from '../schema.js';
import { requireAdmin } from './engine/admin.js';
import { createBot } from './engine/bot.js';
import { escapeHtml } from './engine/format.js';
import { inlineKeyboard } from './engine/keyboard.js';
import { UserError } from './engine/validate.js';
import { QUESTIONS, findQuestion, scoreAnswers } from './quiz.js';
import {
  checkIn, closeSession, createSession, openSessions, recentSessions,
  SESSION_CLOSE_RE, SESSION_CODE_RE, SESSION_NEW_RE, SESSION_DURATION_SEC, sessionStats, summaryText,
} from './sessions.js';
import { formatLocalClock, formatOffset, formatUtcClock, nextDueAt, parseOffset } from './tz.js';

const nowSec = () => Math.floor(Date.now() / 1000);
const MAX_TASK_DELAY = 24 * 3600; // the platform queues a task at most 24 hours ahead

const answersOf = (userId) => db.select().from(labQuizAnswers).where(eq(labQuizAnswers.userId, userId)).all();

async function tzOf(userId) {
  const row = await db.select().from(labSettings).where(eq(labSettings.userId, userId)).get();
  return row?.tzOffset ?? 0;
}

const QUIZ_LEAD =
  '<b>Knowledge check</b> — 3 questions. Your first answer counts; only the option you picked is stored, never a grade.';

function questionMessage(idx) {
  const q = QUESTIONS[idx];
  return `<b>Question ${idx + 1}/${QUESTIONS.length}</b>\n${escapeHtml(q.en)}`;
}

function quizKeyboard(idx) {
  const q = QUESTIONS[idx];
  return q.choices.map((c, i) => [{ text: c.en, data: `quiz:${q.id}:${i}` }]);
}

export const commands = {
  checkin: {
    description: 'Check in to a lab session',
    run: async ({ userId, args, reply }) => {
      const code = (args.trim().split(/\s+/)[0] ?? '').toLowerCase();
      const open = await openSessions(5);
      let target = code;
      if (!target) {
        if (open.length === 0) throw new UserError('No session is open right now.');
        if (open.length > 1) throw new UserError('More than one session is open; give a code: /checkin <code>.');
        target = open[0].code;
      }
      if (!SESSION_CODE_RE.test(target)) throw new UserError('Usage: /checkin <session-code>');
      const res = await checkIn(userId, target);
      if (!res) throw new UserError('No open session with that code.'); // unknown code and closed window look the same
      const title = escapeHtml(res.session.title);
      await reply(res.already ? `You were already checked in: <b>${title}</b>` : `✓ Checked in to <b>${title}</b>`);
    },
  },

  quiz: {
    description: 'Knowledge check (3 questions)',
    run: async ({ userId, reply }) => {
      const rows = await answersOf(userId);
      const score = scoreAnswers(rows);
      const next = QUESTIONS.find((q) => !rows.some((a) => a.questionId === q.id));
      if (!next) return reply(`You have answered every question: <b>${score.correct}/${score.total}</b> correct.`);
      const idx = QUESTIONS.indexOf(next);
      await reply(`${QUIZ_LEAD}\n\n${questionMessage(idx)}`, { reply_markup: inlineKeyboard(quizKeyboard(idx)) });
    },
  },

  remind: {
    description: 'Remind at a local time: /remind 09:30 tea',
    run: async ({ userId, chatId, args, reply }) => {
      const m = /^(\d{1,2}):(\d{2})\s+([\s\S]{1,200})$/.exec(args.trim());
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
        throw new UserError('Usage: /remind 09:30 tea — the time is in your zone (set it with /tz).');
      }
      const tz = await tzOf(userId);
      const now = nowSec();
      const dueAt = nextDueAt(now, tz, Number(m[1]), Number(m[2]));
      const id = `${userId}:${dueAt}`; // one reminder per user per exact due time
      try {
        await db.insert(labReminders).values({ id, userId, chatId, text: m[3].trim(), dueAt, createdAt: now }).run();
      } catch {
        throw new UserError('You already have a reminder for that exact time.');
      }
      // Precise delivery while the platform can queue far enough ahead; otherwise the sweep catches it.
      if (dueAt - now <= MAX_TASK_DELAY) await tasks.enqueue('sendReminder', { id }, { delay: dueAt - now });
      await reply(`OK, I will remind you at: <i>${formatLocalClock(dueAt, tz)}</i>`);
    },
  },

  reminders: {
    description: 'Pending reminders',
    run: async ({ userId, reply }) => {
      const rows = await db.select().from(labReminders).where(eq(labReminders.userId, userId)).all();
      if (!rows.length) return reply('You have no pending reminders.');
      const tz = await tzOf(userId);
      const lines = rows.map((r) => `• <code>${formatLocalClock(r.dueAt, tz)}</code> — ${escapeHtml(r.text)}`);
      const buttons = rows.map((r) => [{ text: `🗑 ${formatLocalClock(r.dueAt, tz)}`, data: `rem:${r.id}` }]);
      await reply(`<b>Pending reminders</b>\n${lines.join('\n')}`, { reply_markup: inlineKeyboard(buttons) });
    },
  },

  tz: {
    description: 'Your time zone: /tz +3',
    run: async ({ userId, args, reply }) => {
      const min = parseOffset(args);
      if (min === null) {
        return reply(`Usage: /tz +3  (a UTC offset, e.g. -5 or +05:30). Current: ${formatOffset(await tzOf(userId))}`);
      }
      const now = nowSec();
      await db.insert(labSettings).values({ userId, tzOffset: min, updatedAt: now })
        .onConflictDoUpdate({ target: labSettings.userId, set: { tzOffset: min, updatedAt: now } }).run();
      await reply(`Time zone set: ${formatOffset(min)}. /remind times are read in this zone.`);
    },
  },

  app: {
    description: 'Open the Mini App',
    run: async ({ reply }) => {
      const url = await kv.get('app:url'); // written only by the owner-run tasks/setup
      if (typeof url === 'string' && url.startsWith('https://')) {
        return reply('Open the Lab Session Manager:', {
          reply_markup: { inline_keyboard: [[{ text: 'Open', web_app: { url } }]] },
        });
      }
      return reply('The Mini App is not configured yet (the owner sets it with tasks/setup).');
    },
  },

  sessions: {
    description: 'List lab sessions',
    run: async ({ reply }) => {
      const rows = await recentSessions(5);
      if (!rows.length) return reply('No sessions yet.');
      const now = nowSec();
      const lines = rows.map((s) => {
        const open = s.opensAt <= now && s.closesAt > now ? '🟢' : '⚪️';
        return `${open} <code>${escapeHtml(s.code)}</code> — ${escapeHtml(s.title)} (${formatUtcClock(s.opensAt)} → ${formatUtcClock(s.closesAt)})`;
      });
      await reply(`<b>Sessions</b>\n${lines.join('\n')}`);
    },
  },

  session: {
    description: 'Open/close a lab session (admin)',
    run: async ({ userId, args, reply }) => {
      await requireAdmin(userId);
      const arg = args.trim();
      const closeM = SESSION_CLOSE_RE.exec(arg);
      if (closeM) {
        const row = await closeSession(closeM[1].toLowerCase());
        if (!row) throw new UserError('No such session.');
        return reply(`Session closed: <b>${escapeHtml(row.title)}</b>`);
      }
      const m = SESSION_NEW_RE.exec(arg);
      if (!m) return reply('Usage: /session <code> <title>  (open for 2 hours) · /session close <code>');
      const code = m[1].toLowerCase();
      const title = m[2].trim();
      const ok = await createSession(code, title);
      if (!ok) throw new UserError('A session with that code already exists.');
      const closes = nowSec() + SESSION_DURATION_SEC;
      await reply(
        `Session opened: <b>${escapeHtml(title)}</b>\nCode: <code>${escapeHtml(code)}</code> (closes ${formatUtcClock(closes)})\n` +
        `Tell participants to send /checkin ${escapeHtml(code)} or use the Mini App.`,
      );
    },
  },

  summary: {
    description: 'Session summary (admin)',
    run: async ({ userId, args, reply }) => {
      await requireAdmin(userId);
      const code = args.trim().toLowerCase();
      if (!SESSION_CODE_RE.test(code)) return reply('Usage: /summary <session-code>');
      const stats = await sessionStats(code);
      if (!stats) throw new UserError('No such session.');
      await reply(summaryText('en', stats));
    },
  },
};

export const bot = createBot({
  title: 'Lab Session Manager',
  commands,
  privacyLines: [
    'Your lab check-ins: a session code and the time you checked in.',
    'Your knowledge-check answers: only the option you chose per question — no score or grade is stored.',
    'Your reminder texts, their due times (UTC, from your /tz zone) and your time-zone offset itself.',
    'Sessions (code, title, window) hold no personal data; summaries carry counts only.',
  ],
  forgetHooks: [
    async (userId) => { await db.delete(labCheckins).where(eq(labCheckins.userId, userId)).run(); },
    async (userId) => { await db.delete(labQuizAnswers).where(eq(labQuizAnswers.userId, userId)).run(); },
    async (userId) => { await db.delete(labReminders).where(eq(labReminders.userId, userId)).run(); },
    async (userId) => { await db.delete(labSettings).where(eq(labSettings.userId, userId)).run(); },
  ],
  callbacks: {
    // quiz:<questionId>:<choice> — malformed data is refused (fail closed), first answer wins
    'quiz:': async ({ userId, rest, reply }) => {
      const [qid, raw] = rest.split(':');
      const q = findQuestion(qid ?? '');
      const choice = Number(raw);
      if (!q || !Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) {
        return reply('Invalid choice.');
      }
      const before = await answersOf(userId);
      const first = !before.some((a) => a.questionId === q.id);
      if (first) {
        await db.insert(labQuizAnswers).values({ userId, questionId: q.id, choice, answeredAt: nowSec() }).run();
      }
      const rows = await answersOf(userId);
      const score = scoreAnswers(rows);
      const verdict = !first ? ''
        : choice === q.correct ? '✅ <b>Correct!</b>\n'
        : `❌ <b>Wrong.</b> The right one: ${escapeHtml(q.choices[q.correct].en)}\n`;
      const next = QUESTIONS.find((x) => !rows.some((a) => a.questionId === x.id));
      if (!next) {
        return reply(`${verdict}Knowledge check finished: <b>${score.correct}/${score.total}</b> correct.\n(Only your chosen options are stored; no grade is kept. /forget deletes them.)`);
      }
      const idx = QUESTIONS.indexOf(next);
      await reply(`${verdict}${questionMessage(idx)}`, { reply_markup: inlineKeyboard(quizKeyboard(idx)) });
    },

    // rem:<id> — the row is looked up first, so only the owner's reminder can be deleted
    'rem:': async ({ userId, rest, reply }) => {
      const row = await db.select().from(labReminders).where(eq(labReminders.id, rest)).get();
      if (!row || row.userId !== userId) return reply('No such reminder (or it is not yours).');
      await db.delete(labReminders).where(eq(labReminders.id, rest)).run();
      await reply('Reminder deleted.');
    },
  },
});
