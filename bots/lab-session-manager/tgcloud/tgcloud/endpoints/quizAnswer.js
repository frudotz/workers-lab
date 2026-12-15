import { db } from 'sdk';
import { eq } from 'sdk/db';
import { labQuizAnswers } from '../schema.js';
import { findQuestion, scoreAnswers } from '../lib/quiz.js';

// First answer wins; identity is ctx.initData.user. The correct answers stay on the server.
export default async function (input, ctx) {
  const userId = ctx.initData.user.id;
  const q = findQuestion(String(input.questionId ?? ''));
  const choice = Number(input.choice);
  if (!q || !Number.isInteger(choice) || choice < 0 || choice >= q.choices.length) {
    throw new Error('Invalid question or choice.');
  }
  const rows = await db.select().from(labQuizAnswers).where(eq(labQuizAnswers.userId, userId)).all();
  const first = !rows.some((a) => a.questionId === q.id);
  if (first) {
    await db.insert(labQuizAnswers).values({ userId, questionId: q.id, choice, answeredAt: Math.floor(Date.now() / 1000) }).run();
  }
  const after = await db.select().from(labQuizAnswers).where(eq(labQuizAnswers.userId, userId)).all();
  const score = scoreAnswers(after);
  return { first, ...score, correct: first ? choice === q.correct : null };
}
