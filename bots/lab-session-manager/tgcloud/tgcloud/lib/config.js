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
import { api, cache, db, kv, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { labCheckins, labQuizAnswers, labReminders, labSettings } from '../schema.js';
import { requireAdmin } from './engine/admin.js';
import { createBot } from './engine/bot.js';
import { escapeHtml } from './engine/format.js';
import { inlineKeyboard } from './engine/keyboard.js';
import { rateLimit } from './engine/ratelimit.js';
import { UserError } from './engine/validate.js';
import { QUESTIONS, answersOf, findQuestion, recordAnswer, scoreAnswers } from './quiz.js';
import {
  checkIn, closeSession, createSession, openSessions, recentSessions,
  SESSION_CLOSE_RE, SESSION_CODE_RE, SESSION_NEW_RE, SESSION_DURATION_SEC, sessionStats, summaryText,
} from './sessions.js';
import { hasStudentData } from './student-data.js';
import { formatLocalClock, formatOffset, formatUtcClock, nextDueAt, parseOffset } from './tz.js';

const nowSec = () => Math.floor(Date.now() / 1000);
const MAX_TASK_DELAY = 24 * 3600; // the platform queues a task at most 24 hours ahead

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
      const text = m[3].trim();
      if (hasStudentData(text)) throw new UserError('Remove student numbers and grades from the reminder text.');
      const tz = await tzOf(userId);
      const now = nowSec();
      const dueAt = nextDueAt(now, tz, Number(m[1]), Number(m[2]));
      const { rows } = await db.run(`
        INSERT INTO lab_reminders (id, user_id, chat_id, text, due_at, created_at)
        VALUES (lower(hex(randomblob(16))), :userId, :chatId, :text, :dueAt, :now)
        ON CONFLICT (user_id, due_at) DO NOTHING RETURNING id`,
      { ':userId': userId, ':chatId': chatId, ':text': text, ':dueAt': dueAt, ':now': now });
      if (!rows.length) throw new UserError('You already have a reminder for that exact time.');
      if (dueAt - now <= MAX_TASK_DELAY) {
        await tasks.enqueue('sendReminder', { id: rows[0].id }, { delay: dueAt - now })
          .catch(() => console.warn('Reminder enqueue failed; the sweep will retry.'));
      }
      await reply(`OK, I will remind you at: <i>${formatLocalClock(dueAt, tz)}</i>`);
    },
  },

  reminders: {
    description: 'Pending reminders',
    run: async ({ userId, reply }) => {
      const rows = await db.all(`SELECT id, text, due_at AS dueAt FROM lab_reminders
        WHERE user_id = :userId AND claimed_at IS NULL ORDER BY due_at LIMIT 10`, { ':userId': userId });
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
      if (hasStudentData(title)) throw new UserError('Remove student numbers and grades from the session title.');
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

const handlers = createBot({
  title: 'Lab Session Manager',
  commands,
  privacyLines: [
    'Your lab check-ins: a session code and the time you checked in.',
    'Your knowledge-check answers: only the option you chose per question — no score or grade is stored.',
    'Your reminder texts, their due times (UTC, from your /tz zone) and your time-zone offset itself.',
    'Sessions (code, title, window) hold no personal data; summaries carry counts only.',
  ],
  callbacks: {
    // quiz:<questionId>:<choice> — malformed data is refused (fail closed), first answer wins
    'quiz:': async ({ userId, rest, reply }) => {
      const [qid, raw, extra] = rest.split(':');
      const q = findQuestion(qid ?? '');
      const choice = Number(raw);
      if (!q || extra !== undefined || !/^\d$/.test(raw ?? '') || choice >= q.choices.length) {
        return reply('Invalid choice.');
      }
      const first = await recordAnswer(userId, q.id, choice);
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

    // rem:<id> — deletion is scoped to the owner in SQL.
    'rem:': async ({ userId, rest, reply }) => {
      const { rowsAffected } = await db.run('DELETE FROM lab_reminders WHERE id = :id AND user_id = :userId',
        { ':id': rest, ':userId': userId });
      if (!rowsAffected) return reply('No such reminder (or it is not yours).');
      await reply('Reminder deleted.');
    },
  },
});

// Use a bot-local confirmation handler so storage failures can be reported explicitly.
export const bot = {
  message: handlers.message,
  async callbackQuery(query) {
    if (query.data !== 'forget:confirm') return handlers.callbackQuery(query);
    const userId = query.from.id;
    if (!await rateLimit(`cb:${userId}`)) {
      return api.answerCallbackQuery({ callback_query_id: query.id, text: 'Too many requests.' });
    }
    let text = 'Your stored data has been deleted.';
    try {
      for (const table of [labCheckins, labQuizAnswers, labReminders, labSettings]) {
        await db.delete(table).where(eq(table.userId, userId)).run();
      }
      await Promise.all(['msg', 'cb', 'app'].map((scope) => cache.delete(`rl:${scope}:${userId}`)));
    } catch {
      text = 'Could not delete all your data. Please try /forget again.';
      console.warn('Lab data deletion failed.');
    }
    await api.answerCallbackQuery({ callback_query_id: query.id, text, show_alert: true });
  },
};
