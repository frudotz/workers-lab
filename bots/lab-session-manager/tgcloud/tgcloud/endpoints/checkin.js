import { SESSION_CODE_RE, checkIn, openSessions } from '../lib/sessions.js';

// Identity is ctx.initData.user (verified by the platform before this runs); a user id in the
// request body is ignored.
export default async function (input, ctx) {
  const code = typeof input.code === 'string' ? input.code.trim().toLowerCase() : '';
  const open = await openSessions(5);
  const resolved = code || (open.length === 1 ? open[0].code : '');
  if (!SESSION_CODE_RE.test(resolved)) throw new Error('Session code required.');
  const res = await checkIn(ctx.initData.user.id, resolved);
  if (!res) throw new Error('No open session with that code.');
  return { ok: true, already: res.already, session: { code: res.session.code, title: res.session.title, closesAt: res.session.closesAt } };
}
