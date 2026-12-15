/**
 * Time-zone helpers (tgcloud half). Telegram Serverless schedules are always UTC, one-minute
 * granularity; every per-user time is converted here, in code, from the offset the user set with
 * /tz (minutes east of UTC, like the engine's /tz on Cloudflare).
 */

/** "+3", "-5", "+05:30", "UTC+3" → minutes; null when it is not an offset between -12:00 and +14:00. */
export function parseOffset(raw) {
  const m = /^(?:utc|gmt)?\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?$/i.exec(String(raw ?? '').trim());
  if (!m || Number(m[3] ?? 0) > 59) return null;
  const min = (Number(m[2]) * 60 + Number(m[3] ?? 0)) * (m[1] === '-' ? -1 : 1);
  return min >= -720 && min <= 840 ? min : null;
}

/**
 * The next UTC unix time at which the wall clock at `tzOffsetMinutes` reads `hour:minute`. Pure
 * integer math on unix seconds — the same function the Workers half uses — and always strictly in
 * the future, so a reminder is at most ~24 h away.
 */
export function nextDueAt(now, tzOffsetMinutes, hour, minute) {
  const localSecOfDay = (((now + tzOffsetMinutes * 60) % 86400) + 86400) % 86400;
  let add = hour * 3600 + minute * 60 - localSecOfDay;
  if (add <= 0) add += 86400;
  return now + add;
}

const pad = (n) => String(n).padStart(2, '0');

export function formatOffset(min) {
  if (!min) return 'UTC';
  const a = Math.abs(min);
  return `UTC${min > 0 ? '+' : '-'}${Math.floor(a / 60)}${a % 60 ? `:${pad(a % 60)}` : ''}`;
}

/** "16.12 09:30 (UTC+3)" — the UTC instant shifted into the user's zone, read back as UTC parts. */
export function formatLocalClock(unixSec, tzOffsetMinutes) {
  const d = new Date((unixSec + tzOffsetMinutes * 60) * 1000);
  return `${pad(d.getUTCDate())}.${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} (${formatOffset(tzOffsetMinutes)})`;
}

export function formatUtcClock(unixSec) {
  const d = new Date(unixSec * 1000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}
