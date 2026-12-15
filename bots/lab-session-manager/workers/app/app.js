// The lab Mini App (Workers half). Identity is never taken from this page's state: every call goes to
// /tg/api/<name> with `Authorization: tma <initData>`, and the worker verifies Telegram's HMAC
// signature before the endpoint runs (workers-engine src/bot/initdata.ts). What this script renders
// is display only; the server re-reads every value from D1 on each call.
'use strict';

const tg = window.Telegram && window.Telegram.WebApp;
const inTelegram = Boolean(tg && tg.initData);

const lang = ((inTelegram && tg.initDataUnsafe && tg.initDataUnsafe.user && tg.initDataUnsafe.user.language_code) || navigator.language || 'en')
  .toLowerCase().startsWith('tr') ? 'tr' : 'en';

const TEXT = {
  tr: {
    loading: 'Yükleniyor…',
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
    invalid: 'Geçersiz istek',
    err_generic: 'Bir şeyler ters gitti.',
    err_auth: 'Bu sayfa yalnızca Telegram içinde açılır.',
  },
  en: {
    loading: 'Loading…',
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
    invalid: 'Invalid request',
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

class CallError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/** POST /tg/api/<name> with the launch's init data; the worker checks the signature server-side. */
async function call(name, input = {}) {
  const res = await fetch(`/tg/api/${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `tma ${tg.initData}` },
    body: JSON.stringify(input),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new CallError(res.status, body.title || body.detail || t('err_generic'));
  return body.result;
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

    const mine = state.checkedIn.includes(s.code);
    if (mine) {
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
    fail(e.status === 401 ? t('err_auth') : e.message || t('err_generic'));
    show(e.status === 401 ? 'telegram-only' : 'app');
  }
}

window.addEventListener('error', (e) => fail(`${t('err_generic')} (${e.message || 'script'})`));
window.addEventListener('unhandledrejection', (e) => fail(`${t('err_generic')} (${(e.reason && e.reason.message) || 'promise'})`));
init();
