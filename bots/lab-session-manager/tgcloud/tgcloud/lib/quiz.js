import { db } from 'sdk';
import { eq } from 'sdk/db';
import { labQuizAnswers } from '../schema.js';

export const answersOf = (userId) => db.select().from(labQuizAnswers).where(eq(labQuizAnswers.userId, userId)).all();

export async function recordAnswer(userId, questionId, choice) {
  const { rowsAffected } = await db.run(`
    INSERT INTO lab_quiz_answers (user_id, question_id, choice, answered_at)
    VALUES (:userId, :questionId, :choice, unixepoch())
    ON CONFLICT (user_id, question_id) DO NOTHING`, { ':userId': userId, ':questionId': questionId, ':choice': choice });
  return rowsAffected > 0;
}

/**
 * The lab knowledge check (tgcloud half): the same three fixed questions as the Workers half.
 * Only the chosen option is ever stored; a score is computed on the fly — no grades anywhere.
 */
export const QUESTIONS = [
  {
    id: 'fw-default-policy',
    tr: 'Yeni kurulan bir güvenlik duvarının başlangıç (default) politkası ne olmalı?',
    en: 'What should the default policy of a freshly deployed firewall be?',
    choices: [
      { tr: 'Tüm trafiğe izin ver, gerekeni sonra engelle', en: 'Allow all traffic, block the rest later' },
      { tr: 'Tüm trafiği engelle; yalnız açıkça izin verilen geçsin', en: 'Deny all traffic; only what is explicitly allowed passes' },
      { tr: 'Politika gerekmez, kural listesi yeterlidir', en: 'No policy is needed, a rule list is enough' },
      { tr: 'Yalnız dışarı giden trafiği engelle', en: 'Block only outbound traffic' },
    ],
    correct: 1,
  },
  {
    id: 'dmz-purpose',
    tr: 'DMZ’nin temel amacı nedir?',
    en: 'What is the main purpose of a DMZ?',
    choices: [
      { tr: 'İç ağ ile internet arasında serbest geçiş sağlamak', en: 'To provide free transit between the intranet and the internet' },
      { tr: 'Herkese açık sunucuları iç ağdan ayırmak', en: 'To separate public-facing servers from the internal network' },
      { tr: 'Kablosuz ağ için ek şifreleme katmanı olmak', en: 'To add an encryption layer for the wireless network' },
      { tr: 'Yedek internet hattı sağlamak', en: 'To provide a backup internet line' },
    ],
    correct: 1,
  },
  {
    id: 'stateful-inspection',
    tr: 'Stateful (durum bilgili) güvenlik duvarını stateless olandan ayıran temel özellik nedir?',
    en: 'What separates a stateful firewall from a stateless one?',
    choices: [
      { tr: 'Uygulama katmanında şifreleme yapması', en: 'It encrypts the application layer' },
      { tr: 'IP adreslerini gizlemesi', en: 'It hides IP addresses' },
      { tr: 'Bağlantı durumunu izleyip yalnız geçerli yanıtlara izin vermesi', en: 'It tracks connection state and allows only valid replies' },
      { tr: 'Antivirüs taraması çalıştırması', en: 'It runs antivirus scans' },
    ],
    correct: 2,
  },
];

export const findQuestion = (id) => QUESTIONS.find((q) => q.id === id);

/** The questions as the Mini App may see them: texts and choices, never the correct indexes. */
export const publicQuestions = (locale) =>
  QUESTIONS.map((q, i) => ({
    id: q.id,
    n: i + 1,
    text: locale === 'tr' ? q.tr : q.en,
    choices: q.choices.map((c) => (locale === 'tr' ? c.tr : c.en)),
  }));

/** Score is derived here, on read; nothing grade-like is stored. */
export function scoreAnswers(rows) {
  return {
    answered: rows.length,
    total: QUESTIONS.length,
    correct: rows.filter((r) => findQuestion(r.questionId)?.correct === r.choice).length,
  };
}
