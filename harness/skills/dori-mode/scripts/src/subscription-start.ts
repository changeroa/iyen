import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { FlowDeps } from "./done-flow.ts";
import type { Runner } from "./run.ts";
import { expandHome } from "./config.ts";
import { piModelCommand } from "./iyen-placement.ts";

export type SubscriptionObservation = {
  runId: string;
  errorKind?: string | null;
  responseAt?: string | null;
  actualModel?: string;
};
export type SubscriptionStateReader = (ref: SessionRef, runId: string) => Promise<SubscriptionObservation | null>;
export type SubscriptionFailure = (ref: SessionRef, runId: string, model: string) => Promise<void>;

export function workerCommandFor(agent: string, command: readonly string[], home: string): string[] {
  const args = (agent === "pi" ? piModelCommand(command) : command).map((part) => expandHome(part, home));
  return agent !== "pi" || args[0]!.endsWith("lane-pi")
    ? args
    : [args[0]!, "-e", `${home}/.local/share/iyen-subscription/monitor.mjs`, ...args.slice(1)];
}
function subscriptionReader(hc: string, on: readonly string[], home: string, run: Runner): SubscriptionStateReader {
  return async (_ref, runId) => {
    const path = `${home}/.local/state/iyen-subscription/${runId}.json`;
    const result = await run([hc, "exec", ...on, "--timeout", "9", "--", "cat", path], { timeoutMs: 10000 });
    if (result.code !== 0) return null;
    try {
      return JSON.parse(result.out);
    } catch {
      return null;
    }
  };
}

export function subscriptionCallbacks(hc: string, on: readonly string[], home: string, run: Runner) {
  return {
    subscriptionState: subscriptionReader(hc, on, home, run),
    subscriptionFailure: async (_ref: SessionRef, runId: string, model: string) => {
      const result = await run(
        [
          hc,
          "exec",
          ...on,
          "--timeout",
          "9",
          "--",
          "env",
          `IYEN_SUBSCRIPTION_RUN_ID=${runId}`,
          `${home}/.local/share/iyen-subscription/report-error.mjs`,
          "startup",
          model,
          "lane",
        ],
        { timeoutMs: 10000 },
      );
      if (result.code !== 0) throw new Error("priority delivery unconfirmed");
    },
  };
}

export const piStartupCheck = async (
  deps: FlowDeps,
  ref: SessionRef,
  key: string,
  runId: string,
  model: string,
): Promise<string> => {
  const reportFailure = async (message: string): Promise<string> => {
    try {
      await deps.subscriptionFailure?.(ref, runId, model);
      return message;
    } catch {
      return message + "; priority delivery unconfirmed";
    }
  };
  if (!deps.subscriptionState)
    return `STARTUP_UNCONFIRMED ${key} ${ref.id}: observation unavailable (확인 못 함); run ${runId}`;
  const end = deps.clock.now() + deps.config.startupWaitSeconds * 1000;
  const requested = model.replace(/^anthropic-subscription\//, "claude-sdk/");
  let readable = false;
  while (deps.clock.now() <= end) {
    const state = await deps.subscriptionState(ref, runId).catch(() => null);
    if (state?.runId === runId) {
      readable = true;
      if (state.errorKind === "observer_unavailable")
        return `STARTUP_UNCONFIRMED ${key} ${ref.id}: observation unavailable (확인 못 함); run ${runId}`;
      if (state.errorKind) return reportFailure(`STARTUP_ERROR ${key} ${ref.id}: ${state.errorKind}; run ${runId}`);
      if (state.responseAt) {
        if (!state.actualModel || state.actualModel === "확인 불가")
          return reportFailure(
            `STARTUP_UNCONFIRMED ${key} ${ref.id}: first response observed; actual model unavailable; run ${runId}`,
          );
        if (state.actualModel !== requested && state.actualModel.replace(/-\d{8}$/, "") !== requested)
          return reportFailure(`STARTUP_ERROR ${key} ${ref.id}: model_mismatch; run ${runId}`);
        return `STARTUP_OK ${key} ${ref.id}: first response and provider model confirmed; run ${runId}`;
      }
    }
    if (deps.clock.now() >= end) break;
    await deps.clock.sleep(Math.min(1000, end - deps.clock.now()));
  }
  if (!readable) return `STARTUP_UNCONFIRMED ${key} ${ref.id}: observation unreadable (확인 못 함); run ${runId}`;
  return reportFailure(
    `STARTUP_UNCONFIRMED ${key} ${ref.id}: no first model response within ${deps.config.startupWaitSeconds} s; run ${runId}`,
  );
};
