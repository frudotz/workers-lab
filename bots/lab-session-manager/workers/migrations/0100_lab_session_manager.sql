-- lab-session-manager (WRK-14).
-- Privacy by design: no student numbers and no grades anywhere. A check-in records only that a
-- Telegram user id opted in to a session code; the knowledge check stores the chosen option per
-- question (never a score — the score is computed on the fly); reminders store the user's own text.
CREATE TABLE IF NOT EXISTS lab_sessions (
  code            TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  opens_at        INTEGER NOT NULL,
  closes_at       INTEGER NOT NULL,
  created_at      INTEGER NOT NULL,
  summary_sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS lab_checkins (
  user_id       INTEGER NOT NULL,
  session_code  TEXT NOT NULL,
  checked_in_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_code)
);
CREATE TABLE IF NOT EXISTS lab_quiz_answers (
  user_id     INTEGER NOT NULL,
  question_id TEXT NOT NULL,
  choice      INTEGER NOT NULL,
  answered_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, question_id)
);
CREATE TABLE IF NOT EXISTS lab_reminders (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  chat_id    INTEGER NOT NULL,
  text       TEXT NOT NULL,
  due_at     INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  queued_at  INTEGER,
  sent_at    INTEGER
);
CREATE INDEX IF NOT EXISTS lab_reminders_due ON lab_reminders (sent_at, queued_at, due_at);
CREATE INDEX IF NOT EXISTS lab_reminders_user ON lab_reminders (user_id, sent_at);
CREATE INDEX IF NOT EXISTS lab_checkins_session ON lab_checkins (session_code);
