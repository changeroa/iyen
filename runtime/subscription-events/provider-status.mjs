// Return only normalized timestamps or a boolean. Never expose provider text or resolved credentials.
export function resetTime(text, now = Date.now()) {
  if (typeof text !== 'string') return null;
  const iso = text.match(/\bresets?\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))\b/i);
  if (iso) return Number.isFinite(Date.parse(iso[1])) ? new Date(iso[1]).toISOString() : null;
  const calendar = text.match(/\bresets?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(UTC\)/i);
  if (calendar) {
    const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(calendar[1].toLowerCase());
    const day = Number(calendar[2]), hour = Number(calendar[4]), minute = Number(calendar[5] ?? 0);
    if (day < 1 || day > 31 || hour < 1 || hour > 12 || minute > 59) return null;
    const year = Number(calendar[3] ?? new Date(now).getUTCFullYear());
    const date = new Date(Date.UTC(year, month, day, hour % 12 + (calendar[6].toLowerCase() === 'pm' ? 12 : 0), minute));
    if (date.getUTCMonth() !== month) return null;
    if (!calendar[3] && +date < now) date.setUTCFullYear(year + 1);
    return date.toISOString();
  }
  // Claude's displayed clock-only reset is in the process's local timezone. Do not guess named zones.
  const clock = text.match(/\bresets?\s+(\d{1,2}):(\d{2})\s*(am|pm)(?:\s*\((UTC)\))?(?=\s|$|[.,;])/i);
  if (!clock || /\s*\([^)]*\)/.test(text.slice((clock.index ?? 0) + clock[0].length))) return null;
  const hour = Number(clock[1]), minute = Number(clock[2]);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  const date = new Date(now), h = hour % 12 + (clock[3].toLowerCase() === 'pm' ? 12 : 0);
  if (clock[4]) {
    date.setUTCHours(h, minute, 0, 0);
    if (+date < now) date.setUTCDate(date.getUTCDate() + 1);
  } else {
    date.setHours(h, minute, 0, 0);
    if (+date < now) date.setDate(date.getDate() + 1);
  }
  return date.toISOString();
}

export async function missingAuth(ctx) {
  // getProviderAuth also handles providers whose auth is not an API-key field. Older pi uses getApiKeyForProvider.
  const registry = ctx.modelRegistry, provider = ctx.model?.provider;
  if (!provider || !registry) return false;
  let timer;
  const unavailable = Symbol('unconfirmed');
  try {
    const lookup = registry.getProviderAuth ? registry.getProviderAuth(provider)
      : registry.getApiKeyForProvider ? registry.getApiKeyForProvider(provider)
        : registry.getApiKey ? registry.getApiKey(ctx.model) : unavailable;
    const result = await Promise.race([Promise.resolve(lookup), new Promise(resolve => {
      timer = setTimeout(() => resolve(unavailable), 3000);
    })]);
    return result !== unavailable && !result;
  } catch {
    // An auth resolver/network exception does not prove that no login exists.
    return false;
  } finally { clearTimeout(timer); }
}
