import { db, kv } from 'sdk';
import { ADMIN_KEY, normalizeIds } from './engine/admin.js';
import { nowSec, SESSION_ID_SQL } from './sessions.js';

export async function summaryRecipients() {
  return [...new Set(normalizeIds(await kv.get(ADMIN_KEY)))];
}

const notPreviouslySummarized = `NOT EXISTS (
  SELECT 1 FROM lab_summaries legacy
  WHERE s.session_id IS NULL AND legacy.code = s.code AND legacy.sent_at >= s.closes_at
)`;

export async function pendingSummaries(recipients, limit) {
  if (!recipients.length) return [];
  return db.all(`
    SELECT ${SESSION_ID_SQL} AS sessionId FROM lab_sessions s
    WHERE s.closes_at <= :now AND ${notPreviouslySummarized}
      AND EXISTS (
        SELECT 1 FROM json_each(:recipients) admin
        LEFT JOIN lab_summaries d ON d.code = ${SESSION_ID_SQL} || ':' || admin.value
        WHERE d.code IS NULL OR d.retry_at <= :now
      )
    ORDER BY s.closes_at LIMIT :limit`,
  { ':now': nowSec(), ':recipients': JSON.stringify(recipients), ':limit': limit });
}

export async function pendingRecipients(sessionId, recipients) {
  return db.all(`
    SELECT admin.value AS id FROM json_each(:recipients) admin
    LEFT JOIN lab_summaries d ON d.code = :sessionId || ':' || admin.value
    WHERE d.code IS NULL OR d.retry_at <= :now LIMIT 10`, {
    ':sessionId': sessionId, ':recipients': JSON.stringify(recipients), ':now': nowSec(),
  });
}

export async function claimSummary(sessionId, recipientId) {
  const { rowsAffected } = await db.run(`
    INSERT INTO lab_summaries (code, sent_at, session_id, recipient_id)
    SELECT :key, :now, :sessionId, :recipientId FROM lab_sessions s
    WHERE ${SESSION_ID_SQL} = :sessionId AND s.closes_at <= :now AND ${notPreviouslySummarized}
    ON CONFLICT (code) DO UPDATE SET retry_at = NULL, sent_at = excluded.sent_at
    WHERE lab_summaries.retry_at <= :now`, {
    ':key': `${sessionId}:${recipientId}`, ':now': nowSec(), ':sessionId': sessionId, ':recipientId': recipientId,
  });
  return rowsAffected > 0;
}
