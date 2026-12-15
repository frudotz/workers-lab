/**
 * The lab knowledge check: three fixed questions about firewall basics (BGT207), in Turkish and English.
 * Only the chosen option is ever stored (lab_quiz_answers.choice); a score is computed on the fly and
 * never persisted — no grades anywhere in the database.
 */
import { escapeHtml } from '@workers-lab/engine';

export interface QuizQuestion {
  id: string;
  tr: string;
  en: string;
  choices: { tr: string; en: string }[];
  /** index of the correct choice; never sent to the Mini App */
  correct: number;
}

export const QUIZ_QUESTIONS: readonly QuizQuestion[] = [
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

export const findQuestion = (id: string): QuizQuestion | undefined => QUIZ_QUESTIONS.find((q) => q.id === id);

export const questionText = (locale: string, q: QuizQuestion): string =>
  escapeHtml(locale === 'tr' ? q.tr : q.en);

export const choiceText = (locale: string, q: QuizQuestion, i: number): string =>
  escapeHtml(locale === 'tr' ? q.choices[i]!.tr : q.choices[i]!.en);

/** The questions as the Mini App may see them: texts and choices, never the correct indexes. */
export const publicQuestions = (locale: string) =>
  QUIZ_QUESTIONS.map((q, i) => ({
    id: q.id,
    n: i + 1,
    text: locale === 'tr' ? q.tr : q.en,
    choices: q.choices.map((c) => (locale === 'tr' ? c.tr : c.en)),
  }));

export interface AnswerRow { question_id: string; choice: number }

/** Score is derived here, on read; nothing grade-like is stored. */
export function scoreAnswers(rows: readonly AnswerRow[]): { answered: number; total: number; correct: number } {
  return {
    answered: rows.length,
    total: QUIZ_QUESTIONS.length,
    correct: rows.filter((r) => findQuestion(r.question_id)?.correct === r.choice).length,
  };
}
