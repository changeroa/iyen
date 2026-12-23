// Preloaded into the DUI sync scripts by dui-sync.test.mjs: Linear and Slack answer from here, anything else fails.
import {appendFileSync, readFileSync} from 'node:fs';

const linear = JSON.parse(readFileSync(process.env.TEST_LINEAR_DATA, 'utf8'));
globalThis.fetch = async (url, init) => {
  const {host, pathname} = new URL(url);
  appendFileSync(process.env.TEST_CALLS, `${host}${pathname}\n`);
  if (host === 'api.linear.app') return Response.json({data: linear});
  if (host === 'slack.com' && pathname === '/api/conversations.info') return Response.json({ok: true, channel: {is_private: process.env.TEST_PRIVATE === '1'}});
  throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${host}${pathname}`);
};
