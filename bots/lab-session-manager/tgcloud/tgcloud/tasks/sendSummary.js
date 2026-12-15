/**
 * Sends one closed session's summary to the admin ids (kv, written by the owner-run setup task).
 * The lab_summaries row is the "already sent" mark: the sweep re-queues a session until this task
 * logs it, so a lost task heals on the next sweep instead of being lost forever.
 */
import { db, kv, tasks } from 'sdk';
import { eq } from 'sdk/db';
import { labSummaries } from '../schema.js';
import { ADMIN_KEY, normalizeIds } from '../lib/engine/admin.js';
import { send } from '../lib/engine/bot.js';
import { sessionStats, summaryText } from '../lib/sessions.js';

export default async function ({ code }) {
  if (await db.select().from(labSummaries).where(eq(labSummaries.code, code)).get()) return;

  const stats = await sessionStats(code);
  if (!stats) return;
  const admins = normalizeIds(await kv.get(ADMIN_KEY)); // kv read only; no per-request writes
  for (const id of admins) {
    try {
      await send(id, summaryText('tr', stats));
    } catch (e) {
      const wait = e.parameters?.retry_after;
      if (wait) return tasks.enqueue('sendSummary', { code }, { delay: wait });
      console.warn('summary not delivered', e.code);
    }
  }
  await db.insert(labSummaries).values({ code, sentAt: Math.floor(Date.now() / 1000) }).run();
}
