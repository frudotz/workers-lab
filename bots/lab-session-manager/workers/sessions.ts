/**
 * Lab sessions (WRK-14): an admin opens a code-labelled window, students opt in with /checkin or the
 * Mini App, and when the window closes the same minute sweep that dispatches reminders queues a
 * summary to the bot's owners (ADMIN_CHAT_IDS). Sessions hold no personal data — check-ins and quiz
 * answers are the only user rows, and /forget deletes those (see module.ts).
 */
import {
  defineTask, escapeHtml, formatUtcClock, list, log, nowSec, TelegramError,
  type BotContext, type TaskContext,
} from '@workers-lab/engine';
import { QUIZ_QUESTIONS } from './quiz';
import { hasStudentData } from './student-data';

export const SESSION_DURATION_SEC = 2 * 3_600;
/** The code fragment without anchors, so other patterns can embed it. */
const CODE = '[a-z0-9][a-z0-9-]{1,15}';
export const SESSION_CODE_RE = new RegExp(`^${CODE}$`);
export const SESSION_CLOSE_RE = new RegExp(`^close\\s+(${CODE})$`, 'i');

export interface SessionRow {
  code: string;
  title: string;
  opens_at: number;
  closes_at: number;
}

/** `/session lab1 Firewall temelleri` → { code: 'lab1', title: 'Firewall temelleri' } */
export function parseNewSession(args: string): { code: string; title: string } | null {
  const m = new RegExp(`^(${CODE})\\s+(\\S.{1,99})$`, 'i').exec(args.trim());
  if (!m) return null;
  const title = m[2]!.trim();
  return hasStudentData(title) ? null : { code: m[1]!.toLowerCase(), title };
}

export async function createSession(
  db: D1Database,
  s: { code: string; title: string; opensAt: number; closesAt: number },
): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO lab_sessions (code, title, opens_at, closes_at, created_at, session_id) VALUES (?, ?, ?, ?, ?, lower(hex(randomblob(16))))')
      .bind(s.code, s.title, s.opensAt, s.closesAt, nowSec())
      .run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new Error('session-exists');
    throw e;
  }
}

export async function closeSession(db: D1Database, code: string): Promise<SessionRow | null> {
  return db
    .prepare('UPDATE lab_sessions SET closes_at = min(closes_at, ?) WHERE code = ? RETURNING code, title, opens_at, closes_at')
    .bind(nowSec(), code)
    .first<SessionRow>();
}

/** Fail closed: an unknown code and a closed window look the same to the caller. */
export async function findOpenSession(db: D1Database, code: string, at: number): Promise<SessionRow | null> {
  return db
    .prepare('SELECT code, title, opens_at, closes_at FROM lab_sessions WHERE code = ? AND opens_at <= ? AND closes_at > ?')
    .bind(code, at, at)
    .first<SessionRow>();
}

export async function openSessions(db: D1Database, at: number, limit = 5): Promise<SessionRow[]> {
  const { results } = await db
    .prepare('SELECT code, title, opens_at, closes_at FROM lab_sessions WHERE opens_at <= ? AND closes_at > ? ORDER BY closes_at LIMIT ?')
    .bind(at, at, limit)
    .all<SessionRow>();
  return results;
}

export async function recentSessions(db: D1Database, limit = 5): Promise<SessionRow[]> {
  const { results } = await db
    .prepare('SELECT code, title, opens_at, closes_at FROM lab_sessions ORDER BY closes_at DESC LIMIT ?')
    .bind(limit)
    .all<SessionRow>();
  return results;
}

/**
 * Opt-in check-in. Returns `already: true` when this user had checked in before (the INSERT is a
 * no-op on conflict); `null` means no open session with that code.
 */
export async function checkIn(
  db: D1Database,
  userId: number,
  code: string,
): Promise<{ already: boolean; session: SessionRow } | null> {
  const session = await findOpenSession(db, code, nowSec());
  if (!session) return null;
  const row = await db
    .prepare(`INSERT INTO lab_checkins (user_id, session_code, checked_in_at)
      SELECT ?1, code, ?3 FROM lab_sessions WHERE code = ?2 AND opens_at <= ?3 AND closes_at > ?3
      ON CONFLICT DO NOTHING RETURNING session_code`)
    .bind(userId, code, nowSec())
    .first<{ session_code: string }>();
  if (row) return { already: false, session };
  const stillOpen = await findOpenSession(db, code, nowSec());
  return stillOpen ? { already: true, session: stillOpen } : null;
}

export async function checkedInCodes(db: D1Database, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT session_code FROM lab_checkins WHERE user_id = ?')
    .bind(userId)
    .all<{ session_code: string }>();
  return results.map((r) => r.session_code);
}

export async function sessionStats(db: D1Database, code: string, sessionId: string | null = null) {
  const session = await db
    .prepare(`SELECT code, title, opens_at, closes_at FROM lab_sessions WHERE code = ?1
      AND (?2 IS NULL OR (session_id = ?2 AND closes_at <= ?3))`)
    .bind(code, sessionId, nowSec())
    .first<SessionRow>();
  if (!session) return null;
  const checkins = await db
    .prepare('SELECT COUNT(*) AS n FROM lab_checkins WHERE session_code = ?')
    .bind(code)
    .first<{ n: number }>();
  const quizUsers = await db
    .prepare('SELECT COUNT(DISTINCT user_id) AS n FROM lab_quiz_answers')
    .first<{ n: number }>();
  return {
    session,
    checkins: checkins?.n ?? 0,
    quizUsers: quizUsers?.n ?? 0,
    quizTotal: QUIZ_QUESTIONS.length,
  };
}

/** Counts only — a summary never names or ranks participants. */
export function summaryText(
  locale: string,
  stats: { session: SessionRow; checkins: number; quizUsers: number; quizTotal: number },
): string {
  const tr = locale === 'tr';
  const head = tr ? '📊 Lab oturumu kapandı' : '📊 Lab session closed';
  return (
    `<b>${head}: ${escapeHtml(stats.session.title)}</b>\n` +
    (tr ? `Kod: <code>${escapeHtml(stats.session.code)}</code>` : `Code: <code>${escapeHtml(stats.session.code)}</code>`) + '\n' +
    `${formatUtcClock(stats.session.opens_at)} → ${formatUtcClock(stats.session.closes_at)}\n` +
    (tr
      ? `Giriş yapan: <b>${stats.checkins}</b>`
      : `Checked in: <b>${stats.checkins}</b>`) + '\n' +
    (tr
      ? `Bilgi kontrolüne cevap veren kullanıcı: <b>${stats.quizUsers}</b> (${stats.quizTotal} soru)`
      : `Users who answered the knowledge check: <b>${stats.quizUsers}</b> (${stats.quizTotal} questions)`)
  );
}

function summaryRecipients(env: BotContext['env']): number[] {
  return [...new Set(list(env.ADMIN_CHAT_IDS).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
}

type SummaryInput = { code: string; sessionId: string; recipientId?: number };

/** Queue closed sessions with at least one eligible recipient. Delivery claims live in D1. */
export async function dispatchSessionSummaries(c: BotContext): Promise<void> {
  const recipients = summaryRecipients(c.env);
  if (!recipients.length) return;
  const { results } = await c.env.DB.prepare(`
    SELECT s.code, s.session_id AS sessionId FROM lab_sessions s
    WHERE s.closes_at <= ?1 AND s.summary_sent_at IS NULL AND s.session_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM json_each(?2) admin
        LEFT JOIN lab_summary_deliveries d ON d.session_id = s.session_id AND d.recipient_id = admin.value
        WHERE d.recipient_id IS NULL OR d.retry_at <= ?1
      )
    ORDER BY s.closes_at LIMIT 10`)
    .bind(nowSec(), JSON.stringify(recipients))
    .all<SummaryInput>();
  await Promise.all(results.map((input) => c.enqueue('sendSessionSummary', input)));
}

/** A claim suppresses duplicates. Only a definite 429 makes that recipient retryable. */
export const sendSessionSummary = defineTask<SummaryInput, TaskContext>('sendSessionSummary', async (input, c) => {
  const { code, sessionId, recipientId } = input;
  if (typeof sessionId !== 'string') return;
  const admins = summaryRecipients(c.env);
  const recipients = recipientId === undefined ? admins : admins.filter((id) => id === recipientId);
  if (!recipients.length) return;
  const stats = await sessionStats(c.env.DB, code, sessionId);
  if (!stats) return;
  const text = summaryText('tr', stats);
  const { results: pending } = await c.env.DB.prepare(`
    SELECT admin.value AS id FROM json_each(?2) admin
    LEFT JOIN lab_summary_deliveries d ON d.session_id = ?1 AND d.recipient_id = admin.value
    WHERE d.recipient_id IS NULL OR d.retry_at <= ?3 LIMIT 10`)
    .bind(sessionId, JSON.stringify(recipients), nowSec()).all<{ id: number }>();

  for (const { id } of pending) {
    const claimed = await c.env.DB.prepare(`
      INSERT INTO lab_summary_deliveries (session_id, recipient_id)
      SELECT session_id, ?2 FROM lab_sessions
      WHERE session_id = ?1 AND closes_at <= ?3 AND summary_sent_at IS NULL
      ON CONFLICT (session_id, recipient_id) DO UPDATE SET retry_at = NULL
      WHERE lab_summary_deliveries.retry_at <= ?3 RETURNING recipient_id`)
      .bind(sessionId, id, nowSec()).first();
    if (!claimed) continue;
    try {
      await c.api.sendMessage({ chat_id: id, text, parse_mode: 'HTML' });
    } catch (err) {
      if (err instanceof TelegramError && err.code === 429 && err.retryAfter && err.retryAfter > 0) {
        await c.env.DB.prepare('UPDATE lab_summary_deliveries SET retry_at = ? WHERE session_id = ? AND recipient_id = ?')
          .bind(nowSec() + err.retryAfter, sessionId, id).run();
        await c.enqueue('sendSessionSummary', { code, sessionId, recipientId: id }, { delay: err.retryAfter });
        return;
      }
      log('warn', 'summary send failed', { code, error: String(err) });
    }
  }
});
