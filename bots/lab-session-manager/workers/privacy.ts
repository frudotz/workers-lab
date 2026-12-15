import { log, type CallbackHandler, type UpdateType } from '@workers-lab/engine';

const counterScopes: readonly (UpdateType | 'lab-app')[] = [
  'message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_message',
  'edited_business_message', 'callback_query', 'inline_query', 'pre_checkout_query', 'my_chat_member',
  'chat_member', 'chat_join_request', 'lab-app',
];

export function labDeletions(db: D1Database, userId: number) {
  return [
    db.prepare('DELETE FROM lab_checkins WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM lab_quiz_answers WHERE user_id = ?').bind(userId),
    db.prepare('DELETE FROM lab_reminders WHERE user_id = ?').bind(userId),
  ];
}

/** Delete bot and engine data together before acknowledging the confirmation. */
export const forgetConfirmed: CallbackHandler = async (c) => {
  const { userId } = c;
  if (!c.isPrivate || !userId || c.chatId !== userId) return c.answer(c.t('private_only'), { show_alert: true });

  const { DB: db } = c.env;
  const keys = counterScopes.flatMap((scope) => [`${scope}:${userId}`, `warned:${scope}:${userId}`]);
  try {
    const results = await db.batch([
      ...labDeletions(db, userId),
      db.prepare('DELETE FROM profiles WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM events WHERE user_id = ?').bind(userId),
      db.prepare("DELETE FROM sessions WHERE key LIKE 'session:%:' || ?").bind(String(userId)),
      db.prepare('DELETE FROM web_sessions WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM web_identities WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM link_codes WHERE user_id = ?').bind(userId),
      db.prepare('DELETE FROM counters WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(keys)),
      db.prepare('DELETE FROM users WHERE id = ?').bind(userId),
    ]);
    if (results.some((result) => !result.success)) throw new Error('D1 deletion failed');
  } catch {
    log('error', 'Lab data deletion failed');
    return c.answer(c.t('lab_forget_failed'), { show_alert: true });
  }
  c.session = {};
  await c.answer();
  return c.edit(c.t('forget_done'));
};
