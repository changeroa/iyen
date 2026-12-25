export type Config = {
  /** Shares of the context window. */
  prepareAt: number;
  swapAt: number;
  waitUntil: number;
  forceAt: number;
  /** When the lead comes to rest, a summary is prepared from this many tokens (or half the window, if that is less). */
  idleTokens: number;
  /** Newest part of the conversation that stays word for word. */
  keepRecentTokens: number;
  /** A finished summary is written anew once this much was added after it. */
  refreshTokens: number;
  /** A swap that frees less than this share is not worth losing detail for. */
  minSaving: number;
  /** No stage starts below this many times the fixed floor (prompt, tools, last summary). */
  floorFactor: number;
  /** Cache lifetime. null: read from the provider's usage report. */
  cacheTtlMs: number | null;
  /** Added to the lifetime, for a request that was still on its way. */
  cacheMarginMs: number;
  /** Longest time one summary may take, and the lead waits for one. */
  summaryTimeoutMs: number;
  /** After a failed summary, none is tried for this long below `forceAt`. */
  retryAfterMs: number;
  /** Tool results longer than this are cut before they are first sent. 0 turns it off. */
  toolOutputChars: number;
  keepOriginalsDays: number;
};

export const DEFAULTS: Config = {
  prepareAt: 0.5,
  swapAt: 0.8,
  waitUntil: 0.83,
  forceAt: 0.96,
  idleTokens: 200_000,
  keepRecentTokens: 20_000,
  refreshTokens: 100_000,
  minSaving: 0.2,
  floorFactor: 2,
  cacheTtlMs: null,
  cacheMarginMs: 30_000,
  summaryTimeoutMs: 5 * 60_000,
  retryAfterMs: 5 * 60_000,
  toolOutputChars: 32_000,
  keepOriginalsDays: 14,
};

/** The `leadCompaction` setting: true for the defaults, or an object with the values to change. */
export function readConfig(value: unknown): Config {
  const given = value === true || value == null ? {} : value;
  if (typeof given !== "object" || Array.isArray(given)) throw new Error("leadCompaction must be true or an object");
  const config = { ...DEFAULTS, ...given } as Config;
  for (const [name, setting] of Object.entries(config)) {
    if (!(name in DEFAULTS)) throw new Error(`leadCompaction.${name} is unknown`);
    if (name === "cacheTtlMs" && setting === null) continue;
    if (typeof setting !== "number" || !Number.isFinite(setting) || setting < 0) throw new Error(`leadCompaction.${name} must be a positive number`);
  }
  const { prepareAt, swapAt, waitUntil, forceAt, minSaving } = config;
  if (!(0 < prepareAt && prepareAt <= swapAt && swapAt <= waitUntil && waitUntil <= forceAt && forceAt < 1))
    throw new Error("leadCompaction needs 0 < prepareAt <= swapAt <= waitUntil <= forceAt < 1");
  if (minSaving >= 1) throw new Error("leadCompaction.minSaving must be below 1");
  return config;
}

export type Lines = { idle: number; prepare: number; swap: number; wait: number; force: number; floorTooBig: boolean };

/** Where each stage starts, in tokens. The floor pushes the lines up, because below twice the floor a swap frees too little. */
export function linesFor(config: Config, window: number, floor: number): Lines {
  const force = config.forceAt * window;
  const low = config.floorFactor * floor;
  const line = (tokens: number) => Math.min(force, Math.max(tokens, low));
  return {
    idle: line(Math.min(config.idleTokens, window / 2)),
    prepare: line(config.prepareAt * window),
    swap: line(config.swapAt * window),
    wait: line(config.waitUntil * window),
    force,
    floorTooBig: low > config.swapAt * window,
  };
}

export type Step = {
  /** Start a summary in the background. */
  prepare: boolean;
  /** no: go on. ready: swap if a summary is there. wait: wait for the one being written. force: swap whatever it takes. */
  swap: "no" | "ready" | "wait" | "force";
};

/** After every turn, while the lead may go on working. `behind` is what a new summary would cover on top of the finished one. */
export function atTurnEnd(config: Config, lines: Lines, now: { tokens: number; behind: number | null; writing: boolean }): Step {
  const { tokens } = now;
  const swap = tokens >= lines.force ? "force" : tokens >= lines.wait ? "wait" : tokens >= lines.swap ? "ready" : "no";
  const due = now.behind === null || (swap === "no" && now.behind >= config.refreshTokens);
  return { swap, prepare: tokens >= lines.prepare && due && !now.writing };
}

/** When the lead comes to rest: the cache is still warm and nobody is waiting. `added` is what came after the finished summary. */
export function atRest(config: Config, lines: Lines, now: { tokens: number; added: number | null; writing: boolean }): boolean {
  if (now.writing || now.tokens < lines.idle) return false;
  return now.added === null || now.added >= config.refreshTokens;
}

export const saving = (before: number, after: number): number => (before > 0 ? (before - after) / before : 0);

const HOUR = 3_600_000;
type Cached = { cacheRead?: number; cacheWrite?: number; cacheWrite1h?: number };

/** The newest cache write tells which lifetime the provider uses. Unknown counts as an hour: swapping late is the cheaper mistake. */
function cacheTtl(config: Config, newestFirst: Iterable<Cached>): number {
  if (config.cacheTtlMs !== null) return config.cacheTtlMs;
  for (const { cacheWrite = 0, cacheWrite1h = 0 } of newestFirst) if (cacheWrite > 0) return cacheWrite1h > 0 ? HOUR : 5 * 60_000;
  return HOUR;
}

/** When the provider has dropped the cached conversation, so that sending a shorter one costs nothing extra. */
export const coldAt = (config: Config, lastUse: number, newestFirst: Iterable<Cached>): number =>
  lastUse + cacheTtl(config, newestFirst) + config.cacheMarginMs;

/** The limit a provider names when it refuses a request, such as "prompt is too long: 213462 tokens > 200000 maximum". */
export function namedLimit(error: string | undefined): number | undefined {
  const limit = /tokens?\s*>\s*([\d,]+)\s*maximum/i.exec(error ?? "")?.[1];
  return limit ? Number(limit.replaceAll(",", "")) : undefined;
}
