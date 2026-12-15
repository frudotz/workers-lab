import { kv } from 'sdk';
import { commands } from '../lib/config.js';
import { runSetup } from '../lib/engine/setup.js';

// npx tgcloud run tasks/setup '{ adminIds: [123], appUrl: "https://app123.tgcloud.ai/" }'
// The only place kv is written: the shared library stores the command menu and admin ids, and the
// app URL is kept here so the /app command can offer a web_app button.
export default async function (input) {
  await runSetup(input, commands);
  const appUrl = String(input.appUrl ?? '');
  if (appUrl.startsWith('https://')) await kv.set('app:url', appUrl);
}
