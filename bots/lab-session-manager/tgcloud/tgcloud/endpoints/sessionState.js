import { db } from 'sdk';
import { eq } from 'sdk/db';
import { labQuizAnswers } from '../schema.js';
import { publicQuestions, scoreAnswers } from '../lib/quiz.js';
import { checkedInCodes, openSessions } from '../lib/sessions.js';

// The platform verifies the Mini App's init data before this runs: ctx.initData.user is the caller,
// never anything the page sends. The correct answers stay on the server.
export default async function (_input, ctx) {
  const user = ctx.initData.user;
  const locale = String(user.language_code ?? '').toLowerCase().startsWith('tr') ? 'tr' : 'en';
  const rows = await db.select().from(labQuizAnswers).where(eq(labQuizAnswers.userId, user.id)).all();
  return {
    sessions: await openSessions(5),
    checkedIn: await checkedInCodes(user.id),
    quiz: { ...scoreAnswers(rows), answeredIds: rows.map((r) => r.questionId) },
    questions: publicQuestions(locale),
  };
}
