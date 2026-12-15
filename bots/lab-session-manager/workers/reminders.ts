/**
 * Per-user, time-zone-aware reminders (WRK-14).
 *
 * One cron expression ("* * * * *", see module.ts) dispatches every user's reminder at the right UTC
 * minute: each reminder stores the UTC `due_at` computed from the user's wall clock (`/tz` offset),
 * the minute sweep claims the rows due within the next minute and queues `sendReminder` with the
 * remaining seconds as delay — the engine `reminders` module's pattern, so the whole bot stays at two
 * cron triggers (engine cleanup + this one) out of the account's five.
 */
import {
  defineTask, log, nowSec, TelegramError,
  type BotContext, type TaskContext,
} from '@workers-lab/engine';
import { hasStudentData } from './student-data';

/** `/remind 09:30 çay` → { hour: 9, minute: 30, text: 'çay' }. Times are the user's local clock. */
export function parseLocalRemind(args: string): { hour: number; minute: number; text: string } | null {
  const m = /^(\d{1,2}):(\d{2})\s+([\s\S]{1,200})$/.exec(args.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  const text = m[3]!.trim();
  if (hour > 23 || minute > 59 || hasStudentData(text)) return null;
  return { hour, minute, text };
}

/**
 * The next UTC unix time at which the wall clock at `tzOffsetMinutes` (minutes east of UTC, as `/tz`
 * stores it) reads `hour:minute`. Pure integer math on unix seconds, so it works identically in
 * Workers and in tests; always strictly in the future, so a reminder is at most ~24 h away.
 */
export function nextDueAt(now: number, tzOffsetMinutes: number, hour: number, minute: number): number {
  const localSecOfDay = ((now + tzOffsetMinutes * 60) % 86_400 + 86_400) % 86_400;
  let add = hour * 3_600 + minute * 60 - localSecOfDay;
  if (add <= 0) add += 86_400;
  return now + add;
}

export async function createReminder(
  db: D1Database,
  r: { userId: number; chatId: number; text: string; dueAt: number },
): Promise<number> {
  const row = await db
    .prepare('INSERT INTO lab_reminders (user_id, chat_id, text, due_at, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id')
    .bind(r.userId, r.chatId, r.text, r.dueAt, nowSec())
    .first<{ id: number }>();
  return row?.id ?? 0;
}

export async function pendingReminders(db: D1Database, userId: number, limit = 10) {
  const { results } = await db
    .prepare('SELECT id, text, due_at FROM lab_reminders WHERE user_id = ? AND sent_at IS NULL ORDER BY due_at LIMIT ?')
    .bind(userId, limit)
    .all<{ id: number; text: string; due_at: number }>();
  return results;
}

/** Only the owner's row can go: the user_id filter is the ownership check. */
export async function cancelReminder(db: D1Database, userId: number, id: number): Promise<boolean> {
  const res = await db.prepare('DELETE FROM lab_reminders WHERE id = ? AND user_id = ?').bind(id, userId).run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * The minute sweep's reminder half: claim (queued_at) what is due within the next minute and queue it
 * for its exact second. The enqueue lease expires if the queue loses or refuses a task.
 */
export async function dispatchDueReminders(c: BotContext): Promise<void> {
  const now = nowSec();
  const { results } = await c.env.DB
    .prepare(`UPDATE lab_reminders SET queued_at = ?
              WHERE id IN (
                SELECT id FROM lab_reminders WHERE sent_at IS NULL AND (queued_at IS NULL OR queued_at <= ?)
                  AND due_at <= ? AND (retry_at IS NULL OR retry_at <= ?)
                ORDER BY due_at LIMIT 100
              ) RETURNING id, due_at`)
    .bind(now, now - 5 * 60, now + 60, now)
    .all<{ id: number; due_at: number }>();
  await Promise.all(results.map((r) => c.enqueue('sendReminder', { reminderId: r.id }, { delay: Math.max(0, r.due_at - now) })));
  if (results.length) log('info', 'lab reminders queued', { count: results.length });
}

/** Claims the row (sent_at), then sends it. Two runs for the same id cannot both send. */
export const sendReminder = defineTask<{ reminderId: number }, TaskContext>('sendReminder', async ({ reminderId }, c) => {
  const row = await c.env.DB
    .prepare(`UPDATE lab_reminders SET sent_at = ?1
      WHERE id = ?2 AND sent_at IS NULL AND due_at <= ?1 AND (retry_at IS NULL OR retry_at <= ?1)
      RETURNING chat_id, text`)
    .bind(nowSec(), reminderId)
    .first<{ chat_id: number; text: string }>();
  if (!row) return; // already sent, or deleted by /forget or the cancel button

  try {
    await c.api.sendMessage({ chat_id: row.chat_id, text: `⏰ ${row.text}` });
  } catch (err) {
    if (err instanceof TelegramError && err.code === 429 && err.retryAfter && err.retryAfter > 0) {
      await c.env.DB.prepare('UPDATE lab_reminders SET sent_at = NULL, queued_at = NULL, retry_at = ? WHERE id = ?')
        .bind(nowSec() + err.retryAfter, reminderId).run();
      await c.enqueue('sendReminder', { reminderId }, { delay: err.retryAfter });
      return;
    }
    if (err instanceof TelegramError && err.forbidden) return; // the user blocked the bot; leave it sent
    throw err;
  }
});
