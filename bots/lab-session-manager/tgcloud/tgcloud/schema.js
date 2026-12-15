import { table, integer, text, index, uniqueIndex } from 'sdk/db';

// lab-session-manager (WRK-14), Telegram Serverless half.
// Privacy by design: no student numbers and no grades anywhere. A check-in is a Telegram user id
// plus a session code; the knowledge check stores only the chosen option per question (a score is
// computed on the fly, never stored); reminders keep the user's own text and a UTC due time
// (schedules are UTC — the user's zone is converted in code, see lib/tz.js).
export const labSessions = table('lab_sessions', {
  code: text('code').primaryKey(),
  sessionId: text('session_id'),
  title: text('title').notNull(),
  opensAt: integer('opens_at').notNull(),
  closesAt: integer('closes_at').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  id: uniqueIndex('lab_sessions_instance').on(t.sessionId),
  closes: index('lab_sessions_closes').on(t.closesAt),
}));

export const labCheckins = table('lab_checkins', {
  userId: integer('user_id').notNull(),
  sessionCode: text('session_code').notNull(),
  checkedInAt: integer('checked_in_at').notNull(),
}, (t) => ({
  userSession: uniqueIndex('lab_checkins_user_session').on(t.userId, t.sessionCode),
  session: index('lab_checkins_session').on(t.sessionCode),
}));

export const labQuizAnswers = table('lab_quiz_answers', {
  userId: integer('user_id').notNull(),
  questionId: text('question_id').notNull(),
  choice: integer('choice').notNull(),
  answeredAt: integer('answered_at').notNull(),
}, (t) => ({ userQuestion: uniqueIndex('lab_quiz_user_question').on(t.userId, t.questionId) }));

export const labReminders = table('lab_reminders', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  chatId: integer('chat_id').notNull(),
  text: text('text').notNull(),
  dueAt: integer('due_at').notNull(),
  createdAt: integer('created_at').notNull(),
  claimedAt: integer('claimed_at'),
  retryAt: integer('retry_at'),
}, (t) => ({
  userDue: uniqueIndex('lab_reminders_user_due').on(t.userId, t.dueAt),
  due: index('lab_reminders_due').on(t.claimedAt, t.dueAt),
}));

export const labSettings = table('lab_settings', {
  userId: integer('user_id').primaryKey(),
  tzOffset: integer('tz_offset').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// The legacy code key now holds a session-instance/recipient key for each delivery.
export const labSummaries = table('lab_summaries', {
  code: text('code').primaryKey(),
  sentAt: integer('sent_at').notNull(),
  sessionId: text('session_id'),
  recipientId: integer('recipient_id'),
  retryAt: integer('retry_at'),
});
