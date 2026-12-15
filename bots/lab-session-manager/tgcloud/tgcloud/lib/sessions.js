/**
 * Lab sessions on Telegram Serverless: an admin opens a code-labelled window, participants opt in
 * with /checkin or the Mini App, and the scheduled sweep (tasks/sweep.js) queues a summary once the
 * window closes. Sessions hold no personal data; /forget deletes the user rows (see config.js).
 */
import { db } from 'sdk';
import { asc, desc, eq, gt } from 'sdk/db';
import { labCheckins, labQuizAnswers, labSessions } from '../schema.js';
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

export async function openSessions(limit = 5) {
  const now = nowSec();
  const rows = await db.select().from(labSessions).where(gt(labSessions.closesAt, now)).orderBy(asc(labSessions.closesAt)).limit(100).all();
  return rows.filter((s) => s.opensAt <= now).slice(0, limit);
}

/** Fail closed: an unknown code and a closed window look the same to the caller. */
export async function findOpenSession(code) {
  const now = nowSec();
  const s = await db.select().from(labSessions).where(eq(labSessions.code, code)).get();
  return s && s.opensAt <= now && s.closesAt > now ? s : null;
}

export async function recentSessions(limit = 5) {
  return db.select().from(labSessions).orderBy(desc(labSessions.closesAt)).limit(limit).all();
}

export async function createSession(code, title) {
  if (await db.select().from(labSessions).where(eq(labSessions.code, code)).get()) return false;
  const now = nowSec();
  await db.insert(labSessions).values({ code, title, opensAt: now, closesAt: now + SESSION_DURATION_SEC, createdAt: now }).run();
  return true;
}

export async function closeSession(code) {
  const s = await db.select().from(labSessions).where(eq(labSessions.code, code)).get();
  if (!s) return null;
  const closesAt = nowSec();
  // There is no UPDATE in the query builder we use: close by upserting the same code.
  await db.insert(labSessions).values({ code: s.code, title: s.title, opensAt: s.opensAt, closesAt, createdAt: s.createdAt })
    .onConflictDoUpdate({ target: labSessions.code, set: { closesAt } }).run();
  return { ...s, closesAt };
}

/** Opt-in check-in; `already: true` when this user had checked in before. */
export async function checkIn(userId, code) {
  const session = await findOpenSession(code);
  if (!session) return null;
  const mine = await db.select().from(labCheckins).where(eq(labCheckins.userId, userId)).all();
  const already = mine.some((c) => c.sessionCode === code);
  if (!already) await db.insert(labCheckins).values({ userId, sessionCode: code, checkedInAt: nowSec() }).run();
  return { already, session };
}

export async function checkedInCodes(userId) {
  const rows = await db.select().from(labCheckins).where(eq(labCheckins.userId, userId)).all();
  return rows.map((r) => r.sessionCode);
}

export async function sessionStats(code) {
  const s = await db.select().from(labSessions).where(eq(labSessions.code, code)).get();
  if (!s) return null;
  const checkins = (await db.select().from(labCheckins).where(eq(labCheckins.sessionCode, code)).all()).length;
  const quizUsers = new Set((await db.select().from(labQuizAnswers).all()).map((a) => a.userId)).size;
  return { session: s, checkins, quizUsers, quizTotal: QUESTIONS.length };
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
