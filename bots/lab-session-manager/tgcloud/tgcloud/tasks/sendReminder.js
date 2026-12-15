import { db, tasks } from 'sdk';
import { send } from '../lib/engine/bot.js';
import { escapeHtml } from '../lib/engine/format.js';
import { nowSec } from '../lib/sessions.js';

export default async function ({ id }) {
  const params = { ':id': id, ':now': nowSec() };
  const { rows: [reminder] } = await db.run(`
    UPDATE lab_reminders SET claimed_at = :now
    WHERE id = :id AND claimed_at IS NULL AND due_at <= :now AND COALESCE(retry_at, 0) <= :now
    RETURNING chat_id AS chatId, text`, params);
  if (!reminder) return;

  try {
    await send(reminder.chatId, `⏰ ${escapeHtml(reminder.text)}`);
  } catch (error) {
    const wait = error.code === 429 ? error.parameters?.retry_after : 0;
    if (Number.isInteger(wait) && wait > 0) {
      const { rows } = await db.run(`
        UPDATE lab_reminders SET claimed_at = NULL, retry_at = :retryAt,
          id = CASE WHEN instr(id, ':') > 0 THEN lower(hex(randomblob(16))) ELSE id END
        WHERE id = :id RETURNING id`, { ':id': id, ':retryAt': nowSec() + wait });
      if (rows.length && wait <= 86_400) await tasks.enqueue('sendReminder', { id: rows[0].id }, { delay: wait });
      return;
    }
    console.warn('Reminder send failed', error.code);
  }
  await db.run('DELETE FROM lab_reminders WHERE id = :id', { ':id': id });
}
