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
  return { code: m[1]!.toLowerCase(), title: m[2]!.trim() };
}

export async function createSession(
  db: D1Database,
  s: { code: string; title: string; opensAt: number; closesAt: number },
): Promise<void> {
  try {
    await db
      .prepare('INSERT INTO lab_sessions (code, title, opens_at, closes_at, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(s.code, s.title, s.opensAt, s.closesAt, nowSec())
      .run();
  } catch (e) {
    if (String(e).includes('UNIQUE')) throw new Error('session-exists');
    throw e;
  }
}

export async function closeSession(db: D1Database, code: string): Promise<SessionRow | null> {
  return db
    .prepare('UPDATE lab_sessions SET closes_at = ? WHERE code = ? RETURNING code, title, opens_at, closes_at')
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
    .prepare('INSERT INTO lab_checkins (user_id, session_code, checked_in_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING session_code')
    .bind(userId, code, nowSec())
    .first<{ session_code: string }>();
  return { already: row == null, session };
}

export async function checkedInCodes(db: D1Database, userId: number): Promise<string[]> {
  const { results } = await db
    .prepare('SELECT session_code FROM lab_checkins WHERE user_id = ?')
    .bind(userId)
    .all<{ session_code: string }>();
  return results.map((r) => r.session_code);
}

export async function sessionStats(db: D1Database, code: string) {
  const session = await db
    .prepare('SELECT code, title, opens_at, closes_at FROM lab_sessions WHERE code = ?')
    .bind(code)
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

/**
 * The minute sweep's session half: queue one summary task per closed, not-yet-summarized session.
 * The task claims the row (summary_sent_at) itself, so a re-queue cannot double-send.
 */
export async function dispatchSessionSummaries(c: BotContext): Promise<void> {
  const { results } = await c.env.DB
    .prepare('SELECT code FROM lab_sessions WHERE closes_at <= ? AND summary_sent_at IS NULL ORDER BY closes_at LIMIT 10')
    .bind(nowSec())
    .all<{ code: string }>();
  await Promise.all(results.map((r) => c.enqueue('sendSessionSummary', { code: r.code })));
  if (results.length) log('info', 'lab session summaries queued', { count: results.length });
}

/** Claims the session (summary_sent_at), then sends the counts to every owner in ADMIN_CHAT_IDS.
 * A flood-control retry re-enters with `retry: true`, past the claim, because the row is already taken. */
export const sendSessionSummary = defineTask<{ code: string; retry?: boolean }, TaskContext>('sendSessionSummary', async ({ code, retry }, c) => {
  if (!retry) {
    const claimed = await c.env.DB
      .prepare('UPDATE lab_sessions SET summary_sent_at = ? WHERE code = ? AND summary_sent_at IS NULL RETURNING code')
      .bind(nowSec(), code)
      .first<{ code: string }>();
    if (!claimed) return; // already summarized
  }

  const stats = await sessionStats(c.env.DB, code);
  if (!stats) return;
  const admins = list(c.env.ADMIN_CHAT_IDS);
  if (!admins.length) return log('warn', 'summary has no recipients: set ADMIN_CHAT_IDS', { code });

  const text = summaryText('tr', stats);
  for (const id of admins) {
    try {
      await c.api.sendMessage({ chat_id: Number(id), text, parse_mode: 'HTML' });
    } catch (err) {
      if (err instanceof TelegramError && err.retryAfter) {
        await c.enqueue('sendSessionSummary', { code, retry: true }, { delay: err.retryAfter });
        return;
      }
      log('warn', 'summary send failed', { code, error: String(err) });
    }
  }
});
