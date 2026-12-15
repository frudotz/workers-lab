import { db, tasks } from 'sdk';
import { send } from '../lib/engine/bot.js';
import { nowSec, sessionStats, summaryText } from '../lib/sessions.js';
import { claimSummary, pendingRecipients, summaryRecipients } from '../lib/summary-delivery.js';

export default async function ({ sessionId, recipientId }) {
  if (typeof sessionId !== 'string') return;
  const admins = await summaryRecipients();
  const recipients = recipientId === undefined ? admins : admins.filter((id) => id === recipientId);
  if (!recipients.length) return;
  const stats = await sessionStats(null, sessionId);
  if (!stats) return;
  const text = summaryText('tr', stats);

  for (const { id } of await pendingRecipients(sessionId, recipients)) {
    if (!await claimSummary(sessionId, id)) continue;
    try {
      await send(id, text);
    } catch (error) {
      const wait = error.code === 429 ? error.parameters?.retry_after : 0;
      if (Number.isInteger(wait) && wait > 0) {
        await db.run('UPDATE lab_summaries SET retry_at = :retryAt WHERE code = :key',
          { ':retryAt': nowSec() + wait, ':key': `${sessionId}:${id}` });
        if (wait <= 86_400) await tasks.enqueue('sendSummary', { sessionId, recipientId: id }, { delay: wait });
        return;
      }
      console.warn('Summary send failed', error.code);
    }
  }
}
