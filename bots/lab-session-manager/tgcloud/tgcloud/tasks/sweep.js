import { db, tasks } from 'sdk';
import { nowSec, SESSION_ID_SQL } from '../lib/sessions.js';
import { pendingSummaries, summaryRecipients } from '../lib/summary-delivery.js';

const RETENTION_SEC = 90 * 86_400;
const ENQUEUE_LIMIT = 10;

export default async function () {
  const now = nowSec();
  const cutoff = { ':cutoff': now - RETENTION_SEC };
  await db.run('DELETE FROM lab_checkins WHERE session_code IN (SELECT code FROM lab_sessions WHERE closes_at < :cutoff)', cutoff);
  await db.run('DELETE FROM lab_sessions WHERE closes_at < :cutoff', cutoff);
  await db.run(`DELETE FROM lab_summaries WHERE sent_at < :cutoff
    AND NOT EXISTS (SELECT 1 FROM lab_sessions s
      WHERE lab_summaries.session_id = ${SESSION_ID_SQL} OR (lab_summaries.session_id IS NULL AND lab_summaries.code = s.code))`, cutoff);
  await db.run('DELETE FROM lab_reminders WHERE claimed_at < :cutoff', cutoff);

  // Replace IDs from the previous format before putting any of them back on the queue.
  const reminderParams = { ':overdue': now - 60, ':now': now, ':limit': ENQUEUE_LIMIT };
  await db.run(`
    UPDATE lab_reminders SET id = lower(hex(randomblob(16)))
    WHERE id IN (
      SELECT id FROM lab_reminders WHERE claimed_at IS NULL AND due_at < :overdue
        AND COALESCE(retry_at, 0) <= :now AND instr(id, ':') > 0
      ORDER BY due_at LIMIT :limit
    )`, reminderParams);
  const reminders = await db.all(`
    SELECT id FROM lab_reminders WHERE claimed_at IS NULL AND due_at < :overdue
      AND COALESCE(retry_at, 0) <= :now AND instr(id, ':') = 0
    ORDER BY due_at LIMIT :limit`, reminderParams);
  const summaries = await pendingSummaries(await summaryRecipients(), ENQUEUE_LIMIT);

  // Interleave the two streams so both make progress when the shared budget fills.
  const jobs = [];
  for (let i = 0; jobs.length < ENQUEUE_LIMIT && (reminders[i] || summaries[i]); i++) {
    if (reminders[i]) jobs.push(['sendReminder', reminders[i]]);
    if (summaries[i] && jobs.length < ENQUEUE_LIMIT) jobs.push(['sendSummary', summaries[i]]);
  }
  for (const [name, input] of jobs) {
    await tasks.enqueue(name, input).catch(() => console.warn('Lab sweep enqueue failed', name));
  }
}
