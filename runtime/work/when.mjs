// Deadlines as people write them: 30m, 2h, 18:00 (Seoul, tomorrow when it has passed), 2026-01-31 18:00 or an ISO time.
const UNIT = {m: 60_000, h: 3600_000, d: 86400_000};
const DAY = 86400_000, SEOUL = 9 * 3600_000;
export function duration(text) {
  const found = /^\+?(\d+)([mhd])$/.exec(text ?? '');
  return found ? Number(found[1]) * UNIT[found[2]] : null;
}
/** An ISO time, or null when the text is no time. */
export function when(text, now = Date.now()) {
  const value = String(text ?? '').trim(), after = duration(value);
  if (after !== null) return new Date(now + after).toISOString();
  const clock = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (clock) {
    const at = Math.floor((now + SEOUL) / DAY) * DAY - SEOUL + clock[1] * UNIT.h + clock[2] * UNIT.m;
    return new Date(at > now ? at : at + DAY).toISOString();
  }
  const local = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)$/.exec(value);
  const at = Date.parse(local ? `${local[1]}T${local[2]}:00+09:00` : /^\d{4}-\d\d-\d\dT/.test(value) ? value : NaN);
  return Number.isNaN(at) ? null : new Date(at).toISOString();
}
