import { endpointUser } from '../lib/endpoint.js';
import { answersOf, publicQuestions, scoreAnswers } from '../lib/quiz.js';
import { checkedInCodes, openSessions } from '../lib/sessions.js';

// The platform verifies the Mini App's init data before this runs: ctx.initData.user is the caller,
// never anything the page sends. The correct answers stay on the server.
export default async function (_input, ctx) {
  const user = await endpointUser(ctx);
  const locale = String(user.language_code ?? '').toLowerCase().startsWith('tr') ? 'tr' : 'en';
  const rows = await answersOf(user.id);
  return {
    sessions: await openSessions(5),
    checkedIn: await checkedInCodes(user.id),
    quiz: { ...scoreAnswers(rows), answeredIds: rows.map((r) => r.questionId) },
    questions: publicQuestions(locale),
  };
}
