// mcp.mjs <langfuse> list | call <tool> '<json args>'
// Minimal Streamable-HTTP MCP client for scheduled jobs. Credentials are read from their
// existing files at call time and never printed.
//   gisul: removed 2026-11-17 (decommissioned; tokens revoked)
//   langfuse: jp.cloud.langfuse.com, url + Authorization in ~/.config/secrets/langfuse-mcp.json
//             (moved to ~/.config/secrets 2026-11-01)
import {readFileSync} from 'node:fs';
const [server, op, tool, rawArgs] = process.argv.slice(2);
const servers = {
  langfuse: () => {
    const c = JSON.parse(readFileSync('/Users/iyen/.config/secrets/langfuse-mcp.json', 'utf8'));
    return {url: c.url, auth: c.authorization};
  },
};
if (!servers[server] || !['list', 'call'].includes(op) || (op === 'call' && !tool)) {
  console.error("usage: mcp.mjs <langfuse> list | call <tool> '<json>'"); process.exit(64);
}
const {url, auth} = servers[server]();
let sid;
async function rpc(method, params, notify = false, retried = false) {
  const res = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(90000),
    headers: {Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(sid ? {'Mcp-Session-Id': sid} : {})},
    body: JSON.stringify({jsonrpc: '2.0', method, params, ...(notify ? {} : {id: Date.now()})}),
  });
  sid = res.headers.get('mcp-session-id') || sid;
  const text = await res.text();
  if (notify) return null;
  if (res.status === 429 && !retried) {
    // Each CLI call is 3 HTTP requests; honor retry-after once instead of failing the job.
    let wait = Number(res.headers.get('retry-after'));
    try { wait = JSON.parse(text).details?.retryAfterSeconds ?? wait; } catch {}
    if (!(wait >= 0)) wait = 10;
    console.error(`MCP_RETRY ${method}: HTTP 429, waiting ${Math.min(wait, 60) + 1}s`);
    await new Promise(r => setTimeout(r, (Math.min(wait, 60) + 1) * 1000));
    return rpc(method, params, notify, true);
  }
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${text.slice(0, 500)}`);
  const body = (res.headers.get('content-type') || '').includes('event-stream')
    ? text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean).pop()
    : text;
  const msg = JSON.parse(body);
  if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error).slice(0, 500)}`);
  return msg.result;
}
try {
  await rpc('initialize', {protocolVersion: '2025-03-26', capabilities: {}, clientInfo: {name: 'dori-cron', version: '1'}});
  await rpc('notifications/initialized', undefined, true);
  if (op === 'list') {
    const r = await rpc('tools/list', {});
    for (const t of r.tools) console.log(JSON.stringify({name: t.name, description: (t.description || '').slice(0, 300), inputSchema: t.inputSchema}));
  } else {
    const r = await rpc('tools/call', {name: tool, arguments: rawArgs ? JSON.parse(rawArgs) : {}});
    for (const c of r.content || []) console.log(c.type === 'text' ? c.text : JSON.stringify(c));
    if (r.isError) process.exit(2);
  }
} catch (e) {
  console.error('MCP_ERROR ' + e.message);
  process.exit(1);
}
