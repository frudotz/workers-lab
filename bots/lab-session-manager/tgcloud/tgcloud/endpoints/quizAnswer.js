import { EndpointError } from 'sdk';
import { endpointUser } from '../lib/endpoint.js';
import { answersOf, findQuestion, recordAnswer, scoreAnswers } from '../lib/quiz.js';

export default async function (input, ctx) {
  const { id } = await endpointUser(ctx);
  const q = findQuestion(input?.questionId);
  const choice = input?.choice;
  if (!q || !Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) {
    throw new EndpointError('Invalid question or choice.');
  }
  const first = await recordAnswer(id, q.id, choice);
  return { first, ...scoreAnswers(await answersOf(id)), correct: first ? choice === q.correct : null };
}
