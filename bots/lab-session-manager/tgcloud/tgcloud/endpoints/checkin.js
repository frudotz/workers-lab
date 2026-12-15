import { EndpointError } from 'sdk';
import { endpointUser } from '../lib/endpoint.js';
import { SESSION_CODE_RE, checkIn, openSessions } from '../lib/sessions.js';

export default async function (input, ctx) {
  const { id } = await endpointUser(ctx);
  if (input?.code !== undefined && typeof input.code !== 'string') throw new EndpointError('Session code required.');
  let code = input?.code?.trim().toLowerCase() ?? '';
  if (!code) {
    const open = await openSessions(2);
    if (open.length !== 1) throw new EndpointError('Select an open session explicitly.');
    code = open[0].code;
  }
  if (!SESSION_CODE_RE.test(code)) throw new EndpointError('Session code required.');
  const res = await checkIn(id, code);
  if (!res) throw new EndpointError('No open session with that code.');
  return { ok: true, already: res.already, session: { code: res.session.code, title: res.session.title, closesAt: res.session.closesAt } };
}
