# Lab Session Manager (`WRK-14`)

Opt-in lab check-ins, a firewall-basics knowledge check and per-user **timezone-aware** reminders for
BGT207 lab sessions — one idea, two runtimes: Cloudflare Workers (`workers/`) and Telegram Serverless
(`tgcloud/`).

- **Course:** BGT207 (Güvenlik Duvarı Çözümleri)
- **Author:** Hamza Arda Karabacak ([@frudotz](https://github.com/frudotz))
- **Platforms:** Cloudflare Workers (`workers/`) + Telegram Serverless (`tgcloud/`)

## Problem

Instructor-led lab sessions have no lightweight attendance or comprehension signal: attendance lists
leak student numbers into spreadsheets, and "did the room follow the firewall lab?" is guessed rather
than measured. Students also miss session start times because reminders fire at a fixed UTC hour,
which is the wrong local time for half of them.

**Users**

- **The instructor (admin):** opens a code-labelled session window (`/session lab1 Firewall basics`),
  watches opt-in check-ins and knowledge-check participation, and receives an automatic summary when
  the window closes.
- **Students (participants):** opt in themselves with `/checkin lab1` or the Mini App (nothing is
  recorded until they do), answer a 3-question knowledge check in chat or in the app, and set
  reminders in their own time zone (`/tz +3`, `/remind 09:30 lab`).
- **Privacy as a feature:** no student numbers and no grades are stored anywhere — a check-in is a
  Telegram id plus a session code, the quiz stores only the chosen option (a score is computed on
  read and thrown away), and `/forget` deletes every user row after a confirmation button.

## Architecture

```mermaid
flowchart LR
  subgraph Workers["Cloudflare Workers (workers/)"]
    TGW["Telegram webhook<br/>(secret-token verified)"] --> MW["engine middleware<br/>rate limit · i18n · user tracking"]
    MW --> MOD["lab-session-manager module"]
    APP1["Mini App (app/)<br/>POST /tg/api/*"] -->|"Authorization: tma initData<br/>HMAC-verified by the engine"| MOD
    CRON1["cron * * * * *<br/>(one expression)"] --> SWEEP1["minute sweep"]
    SWEEP1 -->|"claim due rows"| D1[("D1: lab_sessions, lab_checkins,<br/>lab_quiz_answers, lab_reminders")]
    SWEEP1 -->|"enqueue, max_retries: 0"| Q[("Queues: sendReminder,<br/>sendSessionSummary")]
    Q --> ADMINS["ADMIN_CHAT_IDS"]
  end
  subgraph tgcloud["Telegram Serverless (tgcloud/)"]
    TGT["Telegram updates"] --> BOT2["createBot commands + callbacks<br/>rate limit on cache.incr"]
    APP2["Mini App (app/)<br/>tg.Serverless.call"] -->|"platform-verified initData"| EP["endpoints: sessionState,<br/>checkin, quizAnswer"]
    CRON2["schedule */5 * * * * (UTC)"] --> SWEEP2["sweep task"]
    SWEEP2 --> DB2[("schema.js tables<br/>(same shape as D1)")]
    SWEEP2 -->|"tasks.enqueue, at most once"| TASKS["sendReminder, sendSummary"]
  end
```

Both halves keep the same logic: the Mini App's identity is **Telegram-signed initData** (the engine
verifies the HMAC on Cloudflare; the platform verifies it on Serverless), results land in D1 / the
Serverless database, and one scheduled trigger dispatches everything by time.

## Commands

| Command | Who | What |
|---|---|---|
| `/checkin [code]` | everyone | opt in to the open session (unknown/closed code → refused) |
| `/quiz` | everyone | 3-question knowledge check; first answer counts, inline buttons |
| `/remind HH:MM text` | everyone | reminder at the next occurrence of that **local** time |
| `/reminders` | everyone | list pending reminders with cancel buttons |
| `/tz +3` | everyone | set the time zone used by `/remind` (Workers: engine `/tz`) |
| `/app` | everyone | open the Mini App (Workers: engine `/app`; tgcloud: web_app button) |
| `/sessions` | everyone | list recent sessions with their windows |
| `/session <code> <title>` | admin | open a 2-hour session window (`/session close <code>` closes it) |
| `/summary <code>` | admin | send a session summary on demand (counts only) |
| `/privacy`, `/forget` | everyone | what is stored; delete all of it (confirmation button) |

## Data stored

Every table on both platforms, and what `/forget` does to it (see `bot.json → dataStored`):

| Table | Columns | `/forget` |
|---|---|---|
| `lab_sessions` | code, title, window, unique session id | kept — shared content, no personal data |
| `lab_checkins` | user_id, session_code, checked_in_at | **deleted** |
| `lab_quiz_answers` | user_id, question_id, choice, answered_at | **deleted** |
| `lab_reminders` | user_id, chat_id, text, due_at, queue/claim and retry timestamps | **deleted** |
| `lab_settings` (tgcloud) | user_id, tz_offset, updated_at | **deleted** |
| `lab_summary_deliveries` (Workers), `lab_summaries` (tgcloud) | session instance, configured admin recipient, claim/retry state | expires with the session |
| engine core (Workers) | users (incl. `tz_offset`), profiles, events, sessions, counters, locks, web_sessions, web_identities, link_codes, seen_updates | user records and per-user counters are deleted |
| tgcloud cache / KV | one-minute request counters, configured admin IDs and app URL | request counters are deleted |

The reminder and session commands reject labeled student numbers and explicit grade entries such
as `not: 85` or `grade=90`. Ordinary dates, amounts and short numbers are accepted.
The quiz score is computed at read time. Session summaries carry aggregate counts.

## Threat model & security controls

- **Webhook authenticity:** every update arrives through the engine's secret-token-verified webhook
  (constant-time compare, empty secret fails closed); unknown/malformed input is refused
  (`UserError` / fail closed) — unknown session codes and closed windows look the same to callers.
- **Mini App identity:** the app never sends an identity; it sends Telegram-signed initData, which
  the engine verifies (HMAC-SHA256 over the launch data, expiry-checked) before an endpoint runs.
  Endpoints use `c.user` / `ctx.initData.user` only — a `user_id` in a request body is ignored (unit
  tested). The correct quiz answers never leave the server.
- **Public door:** `workers_dev` stays `true`, as in `bots/_template`, so a student without a custom
  domain still gets one HTTPS entry point. This Worker has no inner Workers; every route is behind
  the webhook secret, the `ADMIN_TOKEN` or a Telegram-signed `initData`. Behind a custom domain, set
  `workers_dev` to `false`.
- **Admin boundaries:** `/session` and `/summary` sit behind `ownerOnly()` (`ADMIN_CHAT_IDS`) on
  Workers and `requireAdmin` (kv-stored ids, owner-run setup) on tgcloud — both fail closed when
  unconfigured.
- **Injection:** every user or external string is rendered through `escapeHtml` before it reaches a
  `parse_mode: HTML` message (reminder texts, session titles, quiz strings).
- **At-most-once delivery:** tasks atomically claim the reminder or the session-recipient pair
  before sending. An explicit Telegram 429 records the earliest retry time and requeues that
  delivery. The scheduled sweep recovers refused or lost queue entries. A claimed delivery with
  an unknown send outcome stays claimed to avoid sending twice.
- **Quota hygiene (serverless-first):** no KV write per request, update or tick — rate limits use
  D1 counters (Workers) and the atomic `cache.incr` (tgcloud); kv on tgcloud is written only by the
  owner-run `tasks/setup`. Both halves use a **single** scheduled trigger that dispatches by time,
  so the Workers bot occupies 2 of the account's 5 cron triggers (engine cleanup + the minute sweep).
- **Data minimization:** opt-in check-ins, no student numbers, no grades, `/privacy` lists
  everything, `/forget` (confirmation button) deletes every user row on both platforms.

## Run & deploy

```sh
# Workers
cd bots/lab-session-manager/workers
cp .dev.vars.example .dev.vars          # TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET, ADMIN_TOKEN
npx wrangler d1 migrations apply DB --local
npm run dev                             # wrangler dev --test-scheduled

# Deploy (Workers): create D1/KV/queue, put the IDs in wrangler.jsonc, then
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put ADMIN_TOKEN
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
# set ADMIN_CHAT_IDS (vars) and register the webhook + command menu via /admin/tg/setup

# tgcloud — a SECOND bot from BotFather (Serverless enabled), then:
cd bots/lab-session-manager/tgcloud
npx tgcloud login
npx tgcloud push
npx tgcloud migrate
npx tgcloud run tasks/setup '{ adminIds: [YOUR_TELEGRAM_ID], appUrl: "https://app<app_id>.tgcloud.ai/" }'
npx tgcloud status
```

Workers uses a one-minute dispatch cron locally and in production. Use `--test-scheduled` to
invoke it with `/__scheduled?cron=* * * * *`. The tgcloud sweep runs every five minutes.

On an existing tgcloud installation, pause check-in and quiz writes during the schema upgrade.
Run `npx tgcloud run tasks/prepareUniqueRows` before applying the new unique indexes with
`npx tgcloud migrate`. The preparation task keeps the first recorded check-in and quiz answer
in each duplicate group. Fresh installations need only the normal migration.

## Limits

- Reminder precision: Workers fires within the minute of the due time; tgcloud queues an exact
  delayed task (≤24 h ahead — the platform's cap) and the 5-minute sweep backstops anything older,
  so a Serverless reminder can arrive up to ~5 minutes late in the worst case.
- The minute cron is 1,440 invocations/day (Workers); the queries it runs are tiny and indexed, and
  it replaces one cron per reminder time zone — the whole point of dispatch-by-time.
- Summary deliveries use the configured `ADMIN_CHAT_IDS` (Workers) or `adminIds` (tgcloud).
  Each summary task handles up to 10 pending recipients. The next sweep picks up the rest.
- Check in with a typed session code or by selecting an open session in the Mini App. When there
  are multiple open sessions, a session code is required.
- Quiz answers use database uniqueness and keep the first answer for each question.
- The tgcloud sweep shares a budget of 10 task enqueues between overdue reminders and summaries.
- `/tz` stores a fixed UTC offset. Daylight saving time (DST) changes require updating the offset
  manually, and existing reminders keep their original UTC due time. IANA time-zone support is
  outside the project scope.

## Tests

`workers/tests/lab-session-manager.test.ts` and `tgcloud/tests/tgcloud.test.mjs` cover atomic writes,
concurrent delivery claims, 429 and queue recovery, verified Mini App identity, request limits,
input validation, data deletion, and fixed-offset time conversion. Run `npm run check` at the
repository root.
