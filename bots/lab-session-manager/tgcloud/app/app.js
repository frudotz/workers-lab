// The lab Mini App (Telegram Serverless half). Identity is never taken from this page's state:
// every call goes through Telegram.WebApp.Serverless.call, and the platform verifies the launch's
// init data before the endpoint runs — ctx.initData.user is the caller. What this script renders is
// display only; the server re-reads every value from the database on each call.
'use strict';

const tg = window.Telegram && window.Telegram.WebApp;
const inTelegram = Boolean(tg && tg.initData);

const lang = ((inTelegram && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code) || navigator.language || 'en')
  .toLowerCase().startsWith('tr') ? 'tr' : 'en';

const TEXT = {
  tr: {
    no_session: 'Şu anda açık lab oturumu yok. /checkin için bir kod bekle.',
    closes: 'kapanış',
    checkin: 'Giriş yap',
    checked_in: '✓ Giriş yaptın',
    already: 'Zaten giriş yapmışsın',
    answered_all: 'Tüm soruları cevapladın',
    score: 'Doğru: {correct}/{total}',
    correct: '✓ Doğru',
    wrong: '✗ Yanlış',
    again: 'Bu soruyu zaten cevaplamıştın',
    err_generic: 'Bir şeyler ters gitti.',
    err_auth: 'Bu sayfa yalnızca Telegram içinde açılır.',
  },
  en: {
    no_session: 'No lab session is open right now. Wait for a /checkin code.',
    closes: 'closes',
    checkin: 'Check in',
    checked_in: '✓ Checked in',
    already: 'You were already checked in',
    answered_all: 'You have answered every question',
    score: 'Correct: {correct}/{total}',
    correct: '✓ Correct',
    wrong: '✗ Wrong',
    again: 'You already answered this one',
    err_generic: 'Something went wrong.',
    err_auth: 'This page opens inside Telegram only.',
  },
}[lang];
const t = (key, params = {}) => (TEXT[key] || key).replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''));

const $ = (id) => document.getElementById(id);
function show(id) {
  for (const s of ['loading', 'telegram-only', 'app']) $(s).hidden = s !== id;
}
function fail(message) {
  $('error').textContent = message;
  $('error').hidden = !message;
}

/** tgcloud endpoints: the platform sends the init data and verifies it before the endpoint runs. */
function call(name, input = {}) {
  return new Promise((resolve, reject) => {
    tg.Serverless.call(name, input, (err, result) => {
      if (!err) return resolve(result);
      reject(new Error(err.type === 'UNAUTHORIZED' ? t('err_auth') : err.message || t('err_generic')));
    });
  });
}

const clock = (unix) => new Date(unix * 1000).toLocaleString(lang === 'tr' ? 'tr-TR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });

function renderSessions(state) {
  const box = $('sessions');
  box.replaceChildren();
  if (!state.sessions.length) {
    const p = document.createElement('p');
    p.className = 'muted';
    p.textContent = t('no_session');
    box.append(p);
    return;
  }
  for (const s of state.sessions) {
    const card = document.createElement('div');
    card.className = 'card';
    const row = document.createElement('div');
    row.className = 'row';
    const title = document.createElement('strong');
    title.textContent = s.title;
    const code = document.createElement('span');
    code.className = 'code muted';
    code.textContent = s.code;
    row.append(title, code);
    const closes = document.createElement('p');
    closes.className = 'muted small';
    closes.textContent = `${t('closes')}: ${clock(s.closesAt)}`;
    card.append(row, closes);

    if (state.checkedIn.includes(s.code)) {
      const badge = document.createElement('p');
      badge.className = 'badge';
      badge.textContent = t('checked_in');
      card.append(badge);
    } else {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'primary';
      btn.textContent = t('checkin');
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const r = await call('checkin', { code: s.code });
          const badge = document.createElement('p');
          badge.className = 'badge';
          badge.textContent = r.already ? t('already') : t('checked_in');
          btn.replaceWith(badge);
        } catch (e) {
          fail(e.message);
          btn.disabled = false;
        }
      });
      card.append(btn);
    }
    box.append(card);
  }
}

function renderQuiz(state) {
  const box = $('quiz');
  const progress = $('quiz-progress');
  const result = $('quiz-result');
  box.replaceChildren();
  result.textContent = '';
  result.className = '';
  const total = state.quiz.total;
  const answeredIds = state.quiz.answeredIds || [];

  if (answeredIds.length >= total) {
    progress.textContent = t('answered_all');
    result.textContent = t('score', { correct: state.quiz.correct, total });
    result.className = 'ok';
    return;
  }
  progress.textContent = `${answeredIds.length + 1} / ${total}`;
  const next = state.questions.find((q) => !answeredIds.includes(q.id));
  if (!next) return;

  const q = document.createElement('p');
  q.className = 'question';
  q.textContent = `${next.n}. ${next.text}`;
  box.append(q);
  for (const [i, choice] of next.choices.entries()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = choice;
    btn.addEventListener('click', async () => {
      for (const b of box.querySelectorAll('button')) b.disabled = true;
      try {
        const r = await call('quizAnswer', { questionId: next.id, choice: i });
        result.textContent = r.correct === null ? t('again') : r.correct ? t('correct') : t('wrong');
        result.className = r.correct ? 'ok' : 'bad';
        await refresh();
      } catch (e) {
        fail(e.message);
        for (const b of box.querySelectorAll('button')) b.disabled = false;
      }
    });
    box.append(btn);
  }
}

async function refresh() {
  const state = await call('sessionState');
  renderSessions(state);
  renderQuiz(state);
}

async function init() {
  document.documentElement.lang = lang;
  if (!inTelegram) {
    show('telegram-only');
    return;
  }
  tg.ready();
  tg.expand();
  document.documentElement.dataset.tg = '';
  show('loading');
  try {
    await refresh();
    show('app');
  } catch (e) {
    fail(e.message || t('err_generic'));
    show('app');
  }
}

window.addEventListener('error', (e) => fail(`${t('err_generic')} (${e.message || 'script'})`));
window.addEventListener('unhandledrejection', (e) => fail(`${t('err_generic')} (${(e.reason && e.reason.message) || 'promise'})`));
init();
