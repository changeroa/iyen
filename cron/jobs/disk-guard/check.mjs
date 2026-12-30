// fire only when Void guard is not ok; repeat at most daily for the same state
const {prev, fire, skip, run} = await import(`${process.env.IYEN_CODE}/cron/lib/gate.mjs`);
const now = Date.now(), DAY = 864e5;
const r = run('/Users/iyen/.local/bin/void', ['--json', 'guard', 'check'], 90000);
let g = null; try { g = JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))); } catch {}
const state = g?.state ?? 'error';
if (state === 'ok') skip({last: 'ok', firedAt: prev.firedAt ?? 0});
if (!(state !== prev.last || now - (prev.firedAt ?? 0) >= DAY)) skip(prev);
const detail = g ? `${g.state}: ${g.message} (free_percent=${Number(g.free_percent).toFixed(1)})` : `void guard check failed: ${r.out.slice(0, 300)}`;
fire(`[disk-guard] ${detail}`, {last: state, firedAt: now});
