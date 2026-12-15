/**
 * Delivers one reminder (tgcloud half). /remind queued this task with an exact delay when it could
 * (≤24 h ahead); the sweep re-enqueues it as a backstop. Delivery is at-most-once in practice: the
 * row is deleted after the send, and a run that finds no row does nothing.
 */
import { db, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { labReminders } from '../schema.js';
import { send } from '../lib/engine/bot.js';
import { escapeHtml } from '../lib/engine/format.js';

export default async function ({ id }) {
  const r = await db.select().from(labReminders).where(eq(labReminders.id, id)).get();
  if (!r) return; // already delivered, or canceled

  try {
    await send(r.chatId, `⏰ ${escapeHtml(r.text)}`); // parse_mode is HTML: the user's text is data
  } catch (e) {
    const wait = e.parameters?.retry_after;
    if (wait) return tasks.enqueue('sendReminder', { id }, { delay: wait }); // flood control: row stays
    console.warn('reminder not delivered', e.code); // e.g. the bot was blocked: drop it
  }
  await db.delete(labReminders).where(eq(labReminders.id, id)).run();
}
