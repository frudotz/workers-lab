import { EndpointError } from 'sdk';
import { rateLimit } from './engine/ratelimit.js';

export async function endpointUser(ctx) {
  const user = ctx.initData?.user;
  if (!Number.isSafeInteger(user?.id) || user.id <= 0) throw new EndpointError('Telegram user required.');
  if (!await rateLimit(`app:${user.id}`)) {
    throw new EndpointError('Too many requests. Please wait a minute.', { code: 'RATE_LIMITED' });
  }
  return user;
}
