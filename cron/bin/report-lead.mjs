// report-lead.mjs "<text>" -> deliver a lane report to the lead pane through lead-pane.mjs
// (paste only when the lead is idle, verify the composer, then Enter). Retries while busy.
import {createLeadPane} from '/Users/iyen/.dori/runtime/lead-pane.mjs';
import {setTimeout as delay} from 'node:timers/promises';
const text = process.argv[2];
if (!text) { console.error('usage: report-lead.mjs "<text>"'); process.exit(64); }
const lead = createLeadPane();
for (let i = 0; i < 20; i++) {
  const r = await lead.deliver('wZ:p1', text);
  console.log('attempt', i + 1, r);
  if (r !== 'busy') process.exit(r === 'failed' ? 1 : 0);
  await delay(30000);
}
process.exit(2);
