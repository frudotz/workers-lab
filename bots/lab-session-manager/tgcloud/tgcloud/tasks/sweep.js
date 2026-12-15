/**
 * The scheduled sweep (tgcloud.jsonc: every 5 minutes, always UTC). One schedule does all periodic
 * work, dispatching by time — the same idea as the Workers half's single minute cron:
 *   1. retention: sessions closed more than 90 days ago, and their check-ins;
 *   2. reminders whose precise delayed task was lost (or that were more than 24 h away, past the
 *      queue cap): re-enqueue them, at most 10 per run (an SDK cap);
 *   3. closed sessions without a summary yet: queue tasks/sendSummary.js.
 */
import { db, tasks } from 'sdk';
import { desc, eq, inArray, lt } from 'sdk/db';
import { labCheckins, labReminders, labSessions, labSummaries } from '../schema.js';

const RETENTION_SEC = 90 * 86_400;

export default async function () {
  const now = Math.floor(Date.now() / 1000);

  // 1. retention first, so no summary is queued for a session that is about to be deleted
  const stale = await db.select().from(labSessions).where(lt(labSessions.closesAt, now - RETENTION_SEC)).limit(100).all();
  if (stale.length) {
    const codes = stale.map((s) => s.code);
    await db.delete(labSessions).where(inArray(labSessions.code, codes)).run();
    await db.delete(labCheckins).where(inArray(labCheckins.sessionCode, codes)).run();
  }

  // 2. overdue reminders (due more than a minute ago and still present)
  const overdue = await db.select().from(labReminders).where(lt(labReminders.dueAt, now - 60)).limit(10).all();
  for (const r of overdue) await tasks.enqueue('sendReminder', { id: r.id });

  // 3. newest closed sessions without a sent summary
  const closed = await db.select().from(labSessions).where(lt(labSessions.closesAt, now)).orderBy(desc(labSessions.closesAt)).limit(100).all();
  for (const s of closed) {
    const done = await db.select().from(labSummaries).where(eq(labSummaries.code, s.code)).get();
    if (!done) await tasks.enqueue('sendSummary', { code: s.code });
  }
}
