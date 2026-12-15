/**
 * Lab sessions on Telegram Serverless: an admin opens a code-labelled window, participants opt in
 * with /checkin or the Mini App, and the scheduled sweep (tasks/sweep.js) queues a summary once the
 * window closes. Sessions hold no personal data; /forget deletes the user rows (see config.js).
 */
import { db } from 'sdk';
import { desc, eq } from 'sdk/db';
import { labCheckins, labSessions } from '../schema.js';
import { escapeHtml } from './engine/format.js';
import { formatUtcClock } from './tz.js';
import { QUESTIONS } from './quiz.js';

export const SESSION_DURATION_SEC = 2 * 3600;
/** The code fragment without anchors, so other patterns can embed it. */
const CODE = '[a-z0-9][a-z0-9-]{1,15}';
export const SESSION_CODE_RE = new RegExp(`^${CODE}$`);
export const SESSION_CLOSE_RE = new RegExp(`^close\\s+(${CODE})$`, 'i');
export const SESSION_NEW_RE = new RegExp(`^(${CODE})\\s+(\\S.{1,99})$`, 'i');
export const nowSec = () => Math.floor(Date.now() / 1000);
// Existing sessions predate session_id. Their unique code and original creation time identify them.
export const SESSION_ID_SQL = "COALESCE(s.session_id, s.code || ':' || s.created_at)";
const sessionFields = "s.code, s.title, s.opens_at AS opensAt, s.closes_at AS closesAt";

export async function openSessions(limit = 5) {
  const now = nowSec();
  return db.all(`SELECT ${sessionFields} FROM lab_sessions s
                 WHERE s.opens_at <= :now AND s.closes_at > :now ORDER BY s.closes_at LIMIT :limit`,
    { ':now': now, ':limit': limit });
}

export async function recentSessions(limit = 5) {
  return db.select().from(labSessions).orderBy(desc(labSessions.closesAt)).limit(limit).all();
}

export async function createSession(code, title) {
  const now = nowSec();
  const { rowsAffected } = await db.run(`
    INSERT INTO lab_sessions (code, session_id, title, opens_at, closes_at, created_at)
    VALUES (:code, lower(hex(randomblob(16))), :title, :now, :closesAt, :now)
    ON CONFLICT (code) DO NOTHING`,
  { ':code': code, ':title': title, ':now': now, ':closesAt': now + SESSION_DURATION_SEC });
  return rowsAffected > 0;
}

export async function closeSession(code) {
  const { rows } = await db.run(`
    UPDATE lab_sessions SET closes_at = min(closes_at, :now) WHERE code = :code
    RETURNING code, title, opens_at AS opensAt, closes_at AS closesAt`, { ':now': nowSec(), ':code': code });
  return rows[0] ?? null;
}

/** The open-window predicate and the first check-in write run in the same SQL statement. */
export async function checkIn(userId, code) {
  const params = { ':userId': userId, ':code': code };
  const { rows } = await db.run(`
    INSERT INTO lab_checkins (user_id, session_code, checked_in_at)
    SELECT :userId, code, unixepoch() FROM lab_sessions
    WHERE code = :code AND opens_at <= unixepoch() AND closes_at > unixepoch()
    ON CONFLICT (user_id, session_code) DO NOTHING
    RETURNING session_code AS code,
      (SELECT title FROM lab_sessions WHERE code = :code) AS title,
      (SELECT closes_at FROM lab_sessions WHERE code = :code) AS closesAt`, params);
  if (rows.length) return { already: false, session: rows[0] };
  const session = await db.get(`SELECT ${sessionFields} FROM lab_sessions s
    JOIN lab_checkins c ON c.session_code = s.code AND c.user_id = :userId
    WHERE s.code = :code AND s.opens_at <= unixepoch() AND s.closes_at > unixepoch()`, params);
  return session ? { already: true, session } : null;
}

export async function checkedInCodes(userId) {
  const rows = await db.select().from(labCheckins).where(eq(labCheckins.userId, userId)).all();
  return rows.map((r) => r.sessionCode);
}

export async function sessionStats(code, sessionId = null) {
  const row = await db.get(`SELECT ${sessionFields},
    (SELECT COUNT(*) FROM lab_checkins WHERE session_code = s.code) AS checkins,
    (SELECT COUNT(DISTINCT user_id) FROM lab_quiz_answers) AS quizUsers
    FROM lab_sessions s
    WHERE (:code IS NULL OR s.code = :code)
      AND (:sessionId IS NULL OR (${SESSION_ID_SQL} = :sessionId AND s.closes_at <= unixepoch()))`,
  { ':code': code, ':sessionId': sessionId });
  if (!row) return null;
  const { checkins, quizUsers, ...session } = row;
  return { session, checkins, quizUsers, quizTotal: QUESTIONS.length };
}

/** Counts only — a summary never names or ranks participants. */
export function summaryText(locale, stats) {
  const tr = locale === 'tr';
  return (
    `<b>${tr ? '📊 Lab oturumu kapandı' : '📊 Lab session closed'}: ${escapeHtml(stats.session.title)}</b>\n` +
    `${tr ? 'Kod' : 'Code'}: <code>${escapeHtml(stats.session.code)}</code>\n` +
    `${formatUtcClock(stats.session.opensAt)} → ${formatUtcClock(stats.session.closesAt)}\n` +
    `${tr ? 'Giriş yapan' : 'Checked in'}: <b>${stats.checkins}</b>\n` +
    `${tr ? `Bilgi kontrolüne cevap veren kullanıcı: <b>${stats.quizUsers}</b> (${stats.quizTotal} soru)`
      : `Users who answered the knowledge check: <b>${stats.quizUsers}</b> (${stats.quizTotal} questions)`}`
  );
}
