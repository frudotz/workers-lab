ALTER TABLE lab_reminders ADD COLUMN retry_at INTEGER;
ALTER TABLE lab_sessions ADD COLUMN session_id TEXT;
UPDATE lab_sessions SET session_id = lower(hex(randomblob(16)));
CREATE UNIQUE INDEX lab_sessions_id ON lab_sessions (session_id);
CREATE INDEX lab_sessions_closed ON lab_sessions (summary_sent_at, closes_at);

CREATE TABLE lab_summary_deliveries (
  session_id   TEXT NOT NULL REFERENCES lab_sessions(session_id) ON DELETE CASCADE,
  recipient_id INTEGER NOT NULL,
  retry_at     INTEGER,
  PRIMARY KEY (session_id, recipient_id)
);
