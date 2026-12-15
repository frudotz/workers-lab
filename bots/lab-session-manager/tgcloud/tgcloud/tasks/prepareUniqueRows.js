import { db } from 'sdk';

// Owner-run before applying the new unique indexes on an existing installation.
// Keep the first recorded row in each duplicate group from the previous handlers.
export default async function () {
  const checkins = await db.run(`
    DELETE FROM lab_checkins WHERE rowid NOT IN (
      SELECT min(rowid) FROM lab_checkins GROUP BY user_id, session_code
    )`);
  const answers = await db.run(`
    DELETE FROM lab_quiz_answers WHERE rowid NOT IN (
      SELECT min(rowid) FROM lab_quiz_answers GROUP BY user_id, question_id
    )`);
  console.info('Lab duplicate rows removed', { checkins: checkins.rowsAffected, answers: answers.rowsAffected });
}
