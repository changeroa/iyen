import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  cacheUse, cutIndex, fingerprint, lastSwap, sizeAfter, textOf, tokensFrom, viewOf,
  type BranchEntry, type Entry, type Message, type View,
} from "./conversation.ts";
import type { LeadWork, Task } from "./lead-work.ts";
import { atRest, atTurnEnd, coldAt, linesFor, namedLimit, saving, type Config, type Lines } from "./policy.ts";
import { compose, factsIn, fallback, fit, instruction, missingFacts, missingSections, repair, summaryText, SYSTEM, type Fact } from "./summary.ts";

type Usage = Extract<Message, { role: "assistant" }>["usage"];
type Answer = Extract<Message, { role: "assistant" }>;

/** pi's own functions, handed in because they only exist inside pi. */
export type PiParts = {
  toLlm(messages: Message[]): unknown[];
  serialize(llm: unknown[]): string;
  currentSystem(messages: Message[]): Message | undefined;
};

export type Host = {
  config: Config;
  pi: PiParts;
  work: LeadWork;
  now(): number;
  later(ms: number, run: () => void): () => void;
  /** Keeps a finished summary in the session file, so that a restarted lead still has it. */
  remember(ready: Ready): void;
  record(event: string, facts: object): void;
};

/** What the summary was made from. It may only be used while all of this still holds. */
type Basis = { firstKept: string; after: string | null; model: string; covered: string };
export type Ready = Basis & { summary: string; missing: Fact[]; usage?: Usage; how: "prefix" | "text" | "code"; madeAt: number };
type Found = { ready: Ready; cut: number };
type Mode = "prefix" | "text";
type Job = { mode: Mode; stop: AbortController; done: Promise<void> };
export type Swap = { summary: string; firstKeptEntryId: string; tokensBefore: number; usage?: Usage; details: object };

/**
 * Claude Code answers one request at a time per conversation. While it is busy, another request that starts with the same
 * messages is sent from scratch, without the cache. So here a summary shares the conversation only while the lead rests.
 */
const ONE_AT_A_TIME = new Set(["claude-agent-sdk"]);
/** A summary is assumed to be this long before it is written, in characters. */
const TYPICAL_SUMMARY = 12_000;
export const MARK = "lead-compaction";

const sizeWith = (view: View, { ready, cut }: Found): number => sizeAfter(view, cut, ready.summary.length);

/** Adds every number two usage reports hold, the costs inside as well. */
const sum = <T extends object>(a: T, b: T): T => {
  const total = { ...a } as Record<string, unknown>;
  for (const [key, value] of Object.entries(b)) {
    const had = total[key];
    if (typeof value === "number") total[key] = value + (typeof had === "number" ? had : 0);
    else total[key] = value && had && typeof value === "object" ? sum(had as object, value) : value;
  }
  return total as T;
};

export class Compaction {
  private readonly host: Host;
  private ready: Ready | null = null;
  private job: Job | null = null;
  /** A swap at rest, on its way through pi's own compaction. */
  private handed: Swap | null = null;
  private cancelTimer: (() => void) | null = null;
  private failedAt = Number.NEGATIVE_INFINITY;
  private interrupted = 0;
  /** When a summary request last read the lead's cache. */
  private touchedAt = 0;
  /** Windows that turned out smaller than the settings say, by model. */
  private readonly limits = new Map<string, number>();
  private readonly told = new Set<string>();
  private measured: string | null = null;
  private closed = false;

  constructor(host: Host) {
    this.host = host;
  }

  private modelKey = (ctx: ExtensionContext): string => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");

  private window(ctx: ExtensionContext): number {
    const set = ctx.model?.contextWindow ?? 0;
    return Math.min(set, this.limits.get(this.modelKey(ctx)) ?? set);
  }

  /** Null while the size is unknown: right after a swap, until the next answer. */
  private view(ctx: ExtensionContext, unknownSize = false): View | null {
    const usage = ctx.getContextUsage();
    if (!ctx.model || !usage || (usage.tokens === null && !unknownSize)) return null;
    const projection = ctx.sessionManager.buildSessionProjection();
    const system = this.host.pi.currentSystem(projection.messages);
    return viewOf(projection.entries, usage.tokens, system, this.modelKey(ctx));
  }

  private lines = (ctx: ExtensionContext, view: View): Lines => linesFor(this.host.config, this.window(ctx), view.floor);

  /** Says a thing once, until something about it changes. */
  private tell(ctx: ExtensionContext, key: string, message: string): void {
    if (this.told.has(key)) return;
    this.told.add(key);
    ctx.ui.notify(`컴팩션: ${message}`, "warning");
    this.host.record("notice", { message });
  }

  // ---- the summary ------------------------------------------------------------------------------------------------

  private basis(view: View, cut: number): Basis {
    return { firstKept: view.entries[cut].sourceEntry.id, after: view.after, model: view.model, covered: fingerprint(view.entries.slice(0, cut)) };
  }

  /** The finished summary if the messages it covers, the last compaction and the model are still the same. If not, it is dropped. */
  private usable(view: View): Found | null {
    const { ready } = this;
    if (!ready) return null;
    const cut = view.entries.findIndex(({ sourceEntry }) => sourceEntry.id === ready.firstKept);
    const why =
      ready.model !== view.model ? "model" : ready.after !== view.after ? "other compaction" : cut < 0 || fingerprint(view.entries.slice(0, cut)) !== ready.covered ? "messages changed" : null;
    if (!why) return { ready, cut };
    this.ready = null;
    this.host.record("dropped", { why });
    return null;
  }

  /**
   * The finished summary. It is dropped as well when it frees too little by now and a new one from here would free enough:
   * what it covers never grows, so it would only stand in the way.
   */
  private current(ctx: ExtensionContext, view: View): Found | null {
    const found = this.usable(view);
    if (!found || this.frees(ctx, view, sizeWith(view, found))) return found;
    const cut = cutIndex(view, this.host.config.keepRecentTokens);
    const length = Math.max(TYPICAL_SUMMARY, found.ready.summary.length);
    if (cut === null || cut <= found.cut || !this.frees(ctx, view, sizeAfter(view, cut, length))) return found;
    this.ready = null;
    this.host.record("dropped", { why: "frees too little" });
    return null;
  }

  /** What a new summary would cover on top of the finished one. */
  private behind(view: View, { cut }: Found): number {
    const next = cutIndex(view, this.host.config.keepRecentTokens);
    return next === null ? 0 : tokensFrom(view, cut) - tokensFrom(view, next);
  }

  /** An unreadable inbox or worklog must not cost the lead its summary. */
  private facts(messages: Message[]): Fact[] {
    try {
      return factsIn(messages, this.host.work);
    } catch (error) {
      this.host.record("facts unreadable", { error: String(error) });
      return [];
    }
  }

  private messages = (entries: Entry[]): Message[] => entries.flatMap(({ messages }) => messages);

  private async ask(ctx: ExtensionContext, messages: unknown[], signal: AbortSignal, alone: boolean): Promise<{ text: string; usage: Usage }> {
    const level = ctx.thinkingLevel;
    // The same thinking level as the lead's own requests: another one would miss the cache.
    const options = { signal, ...(level && level !== "off" ? { reasoning: level } : {}), ...(alone ? { cacheRetention: "none" } : { sessionId: ctx.sessionManager.getSessionId() }) };
    const context = { ...(alone ? { systemPrompt: SYSTEM } : {}), messages };
    const answer = (await ctx.modelRegistry.streamSimple(ctx.model as never, context as never, options as never).result()) as Answer;
    if (answer.stopReason !== "stop") throw new Error(answer.errorMessage ?? `the summary ended with ${answer.stopReason}`);
    const text = summaryText(answer.content.map((block) => (block.type === "text" ? block.text : "")).join(""));
    if (!text) throw new Error("the summary is empty");
    return { text, usage: answer.usage };
  }

  private asUser = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: this.host.now() });

  private async write(ctx: ExtensionContext, view: View, cut: number, mode: Mode, signal: AbortSignal, focus?: string): Promise<Ready> {
    const { pi, now } = this.host;
    const basis = this.basis(view, cut);
    const covered = this.messages(view.entries.slice(0, cut));
    const facts = this.facts(covered);
    let how: Mode = mode;
    let draft: { text: string; usage: Usage } | undefined;
    if (mode === "prefix") {
      try {
        // Everything the lead's last request held, then one more message: the provider reads it all from its cache.
        draft = await this.ask(ctx, [...pi.toLlm(this.messages(view.entries)), this.asUser(instruction(facts, focus))], signal, false);
        this.touchedAt = now();
      } catch (error) {
        if (signal.aborted) throw error;
        this.host.record("prefix failed", { error: String(error) });
        how = "text";
      }
    }
    if (!draft) {
      const room = (this.window(ctx) * 0.7) / Math.max(view.scale, 0.2);
      const text = fit(pi.serialize(pi.toLlm(covered)), room);
      draft = await this.ask(ctx, [this.asUser(`<conversation>\n${text}\n</conversation>\n\n${instruction(facts, focus)}`)], signal, true);
    }
    let { text: summary, usage } = draft;
    const gaps = missingFacts(summary, facts);
    const sections = missingSections(summary);
    if (gaps.length || sections.length) {
      try {
        const second = await this.ask(ctx, [this.asUser(repair(summary, gaps, sections))], signal, true);
        usage = sum(usage, second.usage);
        // A rewrite that loses more than it adds is worse than the draft.
        if (missingFacts(second.text, facts).length + missingSections(second.text).length < gaps.length + sections.length) summary = second.text;
      } catch (error) {
        // Out of time is no reason to lose the draft. Being told to stop is.
        if (signal.aborted && signal.reason?.name !== "TimeoutError") throw error;
        this.host.record("repair failed", { error: String(error) });
      }
    }
    return { ...basis, summary, missing: missingFacts(summary, facts), usage, how, madeAt: now() };
  }

  /** Starts a summary in the background, unless one is running, one failed just now or it would free too little. */
  private prepare(ctx: ExtensionContext, view: View, mode: Mode, { always = false, focus }: { always?: boolean; focus?: string } = {}): void {
    const { config, now, record } = this.host;
    if (this.job || (!always && now() < this.failedAt + config.retryAfterMs)) return;
    const cut = cutIndex(view, config.keepRecentTokens);
    if (cut === null || (!always && !this.worth(ctx, view, sizeAfter(view, cut, TYPICAL_SUMMARY)))) return;
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(config.summaryTimeoutMs)]);
    const started = now();
    record("prepare", { mode, tokens: view.tokens, floor: view.floor });
    const job: Job = { mode, stop, done: Promise.resolve() };
    this.job = job;
    // Set before the request goes out, so that the lead's next request is not the first to notice.
    job.done = this.write(ctx, view, cut, mode, signal, focus)
      .then((ready) => {
        this.ready = ready;
        this.interrupted = 0;
        this.failedAt = Number.NEGATIVE_INFINITY;
        this.told.delete("failed");
        if (!focus) this.host.remember(ready);
        record("ready", { how: ready.how, ms: now() - started, missing: ready.missing.map(({ kind }) => kind), usage: ready.usage });
      })
      .catch((error: unknown) => {
        if (stop.signal.aborted) return record("stopped", { ms: now() - started });
        this.failedAt = now();
        record("failed", { error: String(error), ms: now() - started });
        this.tell(ctx, "failed", `요약을 만들지 못했어요 (${error instanceof Error ? error.message : error}). 다음 기회에 다시 해요.`);
      })
      .finally(() => {
        if (this.job === job) this.job = null;
      });
  }

  private async finished(ctx: ExtensionContext, signal: AbortSignal | undefined): Promise<void> {
    if (!this.job) return;
    ctx.ui.setStatus(MARK, "요약을 기다리는 중");
    const stopped = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
    try {
      if (!signal?.aborted) await Promise.race([this.job.done, stopped]);
    } finally {
      ctx.ui.setStatus(MARK, undefined);
    }
  }

  // ---- the swap ---------------------------------------------------------------------------------------------------

  /**
   * The size a swap would reach. After one that freed too little, what it missed its estimate by counts on top, or the
   * next one would only repeat it. One that was known to free little says nothing about a summary from a new point.
   */
  private reached(ctx: ExtensionContext, estimate: number): number {
    const last = lastSwap(ctx.sessionManager.getBranch());
    if (last?.after == null || saving(last.before, last.after) >= this.host.config.minSaving) return estimate;
    return last.estimate === null ? Math.max(estimate, last.after) : estimate + Math.max(0, last.after - last.estimate);
  }

  private frees = (ctx: ExtensionContext, view: View, estimate: number): boolean =>
    saving(view.tokens, this.reached(ctx, estimate)) >= this.host.config.minSaving;

  /** Whether a swap would free enough. Says so once if not. */
  private worth(ctx: ExtensionContext, view: View, estimate: number): boolean {
    if (this.frees(ctx, view, estimate)) return true;
    const after = this.reached(ctx, estimate);
    this.tell(ctx, `poor ${view.after}`, `지금 교체해도 ${view.tokens} 토큰이 ${after} 토큰쯤으로밖에 안 줄어서 하지 않아요. 고정 바닥(지시문·툴·지난 요약)은 ${view.floor} 토큰이에요.`);
    return false;
  }

  private openTasks(): Task[] {
    try {
      return this.host.work.openTasks();
    } catch (error) {
      this.host.record("open tasks unreadable", { error: String(error) });
      return [{ id: "", line: `열린 작업 목록을 읽지 못했다(${error}). dori worklog list --open 과 inbox list 로 직접 확인한다.` }];
    }
  }

  private swapWith(ctx: ExtensionContext, view: View, { ready, cut }: Found, stage: string): Swap {
    // What came after the summary stays word for word, but the owner's words may only be in the inbox item it names.
    const kept = view.entries.slice(cut);
    const facts = this.facts(this.messages(kept)).filter(({ kind }) => kind === "request");
    const visible = [ready.summary, ...this.messages(kept).map(textOf)].join("\n");
    const missing = [...ready.missing, ...missingFacts(visible, facts)];
    const summary = compose(ready.summary, missing, this.openTasks(), ctx.sessionManager.getSessionFile());
    const after = sizeAfter(view, cut, summary.length);
    this.host.record("swap", { stage, how: ready.how, before: view.tokens, estimate: after, added: tokensFrom(view, cut) });
    return { summary, firstKeptEntryId: ready.firstKept, tokensBefore: view.tokens, usage: ready.usage, details: { by: MARK, stage, how: ready.how, model: ready.model, estimate: after } };
  }

  /** When there is no time for another try: the finished summary if it frees enough, or else what code writes from here. */
  private lastResort(ctx: ExtensionContext, view: View, found: Found | null): Found | null {
    if (found && this.frees(ctx, view, sizeWith(view, found))) return found;
    this.job?.stop.abort();
    const code = this.byCode(ctx, view);
    return found && (!code || sizeWith(view, found) <= sizeWith(view, code)) ? found : code;
  }

  private byCode(ctx: ExtensionContext, view: View): Found | null {
    const cut = cutIndex(view, this.host.config.keepRecentTokens);
    if (cut === null) return null;
    const covered = this.messages(view.entries.slice(0, cut));
    const summary = fallback(covered, Math.min(60_000, (this.window(ctx) * 0.05) / Math.max(view.scale, 0.2)));
    return { ready: { ...this.basis(view, cut), summary, missing: missingFacts(summary, this.facts(covered)), how: "code", madeAt: this.host.now() }, cut };
  }

  private clear(): void {
    this.ready = null;
    this.job?.stop.abort();
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  // ---- pi's events ------------------------------------------------------------------------------------------------

  private mode = (ctx: ExtensionContext, resting: boolean): Mode =>
    !ONE_AT_A_TIME.has(ctx.model?.api ?? "") || (resting && this.interrupted < 2) ? "prefix" : "text";

  /** Between two requests of a running turn, and after its last one. The returned swap takes effect before the next request. */
  async turnEnd(ctx: ExtensionContext): Promise<Swap | undefined> {
    this.measure(ctx);
    let view = this.view(ctx);
    if (!view) return;
    const lines = this.lines(ctx, view);
    if (lines.floorTooBig)
      this.tell(ctx, "floor", `고정 바닥이 ${view.floor} 토큰이라 창(${this.window(ctx)})에 비해 너무 커요. 지시문이나 툴을 줄여야 컴팩션이 제대로 돌아요.`);
    let found = this.current(ctx, view);
    const step = atTurnEnd(this.host.config, lines, { tokens: view.tokens, behind: found && this.behind(view, found), writing: this.job !== null });
    if (step.prepare) this.prepare(ctx, view, this.mode(ctx, false), { always: step.swap === "force" && this.worthForce(ctx, view) });
    if (step.swap === "no") return;
    if (step.swap !== "ready" && !(found && this.frees(ctx, view, sizeWith(view, found)))) await this.finished(ctx, ctx.signal);
    if (ctx.signal?.aborted) return;
    view = this.view(ctx) ?? view;
    found = this.current(ctx, view);
    if (step.swap === "force") found = this.lastResort(ctx, view, found);
    if (!found || !this.worth(ctx, view, sizeWith(view, found))) return;
    const swap = this.swapWith(ctx, view, found, step.swap === "force" ? "force" : step.swap === "wait" ? "wait" : "full");
    this.clear();
    return swap;
  }

  private worthForce(ctx: ExtensionContext, view: View): boolean {
    const cut = cutIndex(view, this.host.config.keepRecentTokens);
    return cut !== null && this.worth(ctx, view, sizeAfter(view, cut, TYPICAL_SUMMARY));
  }

  /** The lead has nothing left to do. */
  settled(ctx: ExtensionContext): void {
    const view = this.view(ctx);
    if (view) {
      const found = this.current(ctx, view);
      const lines = this.lines(ctx, view);
      const added = found ? tokensFrom(view, found.cut) : null;
      if (atRest(this.host.config, lines, { tokens: view.tokens, added, writing: this.job !== null })) this.prepare(ctx, view, this.mode(ctx, true));
    }
    this.watch(ctx);
  }

  /** Swaps as soon as the cache has expired, while the lead rests. */
  watch(ctx: ExtensionContext): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    const { job } = this;
    if (job) return void job.done.then(() => !this.closed && !this.job && this.watch(ctx));
    if (!this.ready || !ctx.isIdle()) return;
    const { config, now, later } = this.host;
    const view = this.view(ctx);
    const { at, reports } = cacheUse(ctx.sessionManager.getBranch());
    const cold = coldAt(config, Math.max(at ?? 0, this.touchedAt), reports);
    const full = view !== null && view.tokens >= this.lines(ctx, view).swap;
    this.cancelTimer = later(full ? 0 : Math.max(0, cold - now()), () => {
      this.cancelTimer = null;
      this.swapAtRest(ctx, full ? "full" : "cold");
    });
  }

  private swapAtRest(ctx: ExtensionContext, stage: string): void {
    if (!ctx.isIdle() || ctx.hasPendingMessages()) return;
    const view = this.view(ctx);
    const found = view && this.current(ctx, view);
    if (!view || !found || !this.worth(ctx, view, sizeWith(view, found))) return;
    this.handed = this.swapWith(ctx, view, found, stage);
    ctx.compact({
      onComplete: () => this.clear(),
      onError: (error) => {
        this.handed = null;
        this.host.record("swap failed", { error: String(error) });
      },
    });
  }

  /** A run starts. Claude Code must be free again before the lead's own request, or that one is sent without the cache. */
  async starting(ctx: ExtensionContext): Promise<void> {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.job?.mode !== "prefix" || !ONE_AT_A_TIME.has(ctx.model?.api ?? "")) return;
    this.interrupted++;
    this.job.stop.abort();
    // A provider that ignores the stop must not hold up the lead.
    await Promise.race([this.job.done, new Promise((resolve) => this.host.later(5_000, () => resolve(undefined)))]);
  }

  /** pi compacts on its own: `/compact`, its own limit, or a request the provider refused as too long. */
  async beforeCompact(ctx: ExtensionContext, event: { reason: "manual" | "threshold" | "overflow"; customInstructions?: string; signal: AbortSignal }): Promise<Swap | "cancel" | undefined> {
    if (this.handed) {
      const swap = this.handed;
      this.handed = null;
      return swap;
    }
    const { config } = this.host;
    let view = this.view(ctx, true);
    if (!view) return;
    if (event.customInstructions) {
      this.clear();
      await this.finished(ctx, event.signal);
    }
    if (!this.current(ctx, view)) {
      // pi's own limit can be set lower than the floor allows. Then every turn would end in a compaction.
      const low = view.tokens < Math.min(config.floorFactor * view.floor, config.forceAt * this.window(ctx));
      if (event.reason === "threshold" && (low || !this.worthForce(ctx, view))) return "cancel";
      // The provider just refused this conversation, so it cannot be sent once more with a request on top.
      this.prepare(ctx, view, event.reason === "overflow" ? "text" : this.mode(ctx, event.reason === "manual"), { always: true, focus: event.customInstructions });
      await this.finished(ctx, event.signal);
    }
    if (event.signal.aborted) return "cancel";
    view = this.view(ctx, true) ?? view;
    let found = this.current(ctx, view);
    // pi writes its own summary for /compact and reports the error if that fails as well. Below the last line there is
    // still room to go on and try again. Only then does code have to do without a model.
    if (event.reason === "overflow" || (event.reason === "threshold" && view.tokens >= this.lines(ctx, view).force)) found = this.lastResort(ctx, view, found);
    else if (!found) return event.reason === "manual" ? undefined : "cancel";
    if (!found) return;
    if (event.reason === "threshold" && !this.worth(ctx, view, sizeWith(view, found))) return "cancel";
    const swap = this.swapWith(ctx, view, found, event.reason);
    this.clear();
    return swap;
  }

  /** Every answer shows how long the conversation really is, and an error may name the real limit. */
  answer(ctx: ExtensionContext, message: Message): void {
    if (message.role !== "assistant") return;
    const limit = namedLimit(message.errorMessage);
    if (`${message.provider}/${message.model}` !== this.modelKey(ctx)) return;
    if (limit && limit < (ctx.model?.contextWindow ?? 0) && this.limits.get(this.modelKey(ctx)) !== limit) {
      this.limits.set(this.modelKey(ctx), limit);
      this.tell(ctx, `limit ${limit}`, `모델의 실제 한도는 ${limit} 토큰이에요. 설정은 ${ctx.model?.contextWindow} 토큰이라 실제 한도에 맞춰 단계를 다시 잡았어요.`);
    }
  }

  /** Writes down what a swap really saved, from the first answer after it. */
  private measure(ctx: ExtensionContext): void {
    const last = lastSwap(ctx.sessionManager.getBranch());
    if (!last?.first || last.after === null || this.measured === last.id) return;
    this.measured = last.id;
    const { usage } = last.first;
    this.host.record("measured", { before: last.before, after: last.after, saved: saving(last.before, last.after), usage });
  }

  /** A lead that starts again takes up the summary and the limits its session file holds. */
  restore(ctx: ExtensionContext): void {
    this.closed = false;
    this.clear();
    const branch = ctx.sessionManager.getBranch();
    for (const entry of branch) if (entry.type === "message") this.answer(ctx, entry.message);
    this.measured = lastSwap(branch)?.first ? (lastSwap(branch)?.id ?? null) : null;
    this.ready = this.remembered(branch);
    const view = this.ready && this.view(ctx);
    if (view) this.usable(view);
    this.watch(ctx);
  }

  private remembered(branch: BranchEntry[]): Ready | null {
    const from = branch.findLastIndex(({ type }) => type === "compaction");
    const entry = branch.slice(from + 1).findLast((entry) => entry.type === "custom" && entry.customType === MARK);
    const ready = entry?.type === "custom" ? (entry.data as Ready) : null;
    return ready?.summary && ready.covered && Array.isArray(ready.missing) ? ready : null;
  }

  stop(): void {
    this.closed = true;
    this.clear();
  }

  status(ctx: ExtensionContext): object {
    const view = this.view(ctx);
    const branch = ctx.sessionManager.getBranch();
    const { at, reports } = cacheUse(branch);
    const last = lastSwap(branch);
    return {
      tokens: view?.tokens ?? null,
      window: this.window(ctx),
      floor: view && { total: view.floor, prompt: view.prompt },
      lines: view && this.lines(ctx, view),
      summary: this.job ? `writing (${this.job.mode})` : this.ready ? `ready (${this.ready.how})` : "none",
      cacheColdAt: at === null ? null : new Date(coldAt(this.host.config, Math.max(at, this.touchedAt), reports)).toISOString(),
      lastSwap: last && { before: last.before, after: last.after },
    };
  }
}
