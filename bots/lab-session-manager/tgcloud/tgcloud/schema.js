import { table, integer, text } from 'sdk/db';

// lab-session-manager (WRK-14), Telegram Serverless half.
// Privacy by design: no student numbers and no grades anywhere. A check-in is a Telegram user id
// plus a session code; the knowledge check stores only the chosen option per question (a score is
// computed on the fly, never stored); reminders keep the user's own text and a UTC due time
// (schedules are UTC — the user's zone is converted in code, see lib/tz.js).
export const labSessions = table('lab_sessions', {
  code: text('code').primaryKey(),
  title: text('title').notNull(),
  opensAt: integer('opens_at').notNull(),
  closesAt: integer('closes_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const labCheckins = table('lab_checkins', {
  userId: integer('user_id').notNull(),
  sessionCode: text('session_code').notNull(),
  checkedInAt: integer('checked_in_at').notNull(),
});

export const labQuizAnswers = table('lab_quiz_answers', {
  userId: integer('user_id').notNull(),
  questionId: text('question_id').notNull(),
  choice: integer('choice').notNull(),
  answeredAt: integer('answered_at').notNull(),
});

export const labReminders = table('lab_reminders', {
  id: text('id').primaryKey(),
  userId: integer('user_id').notNull(),
  chatId: integer('chat_id').notNull(),
  text: text('text').notNull(),
  dueAt: integer('due_at').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const labSettings = table('lab_settings', {
  userId: integer('user_id').primaryKey(),
  tzOffset: integer('tz_offset').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

// Which closed sessions already had their summary sent (sent = logged here).
export const labSummaries = table('lab_summaries', {
  code: text('code').primaryKey(),
  sentAt: integer('sent_at').notNull(),
});
