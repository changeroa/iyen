import { fork, type ChildProcess } from "node:child_process";
import { Session } from "node:inspector/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { run } from "../slack-common.mjs";
import { nodePath } from "./node-path.ts";

type Reply = { output: string } | { value: string } | { error: string };

const KEEP = 50_000;
const shorten = (text: string): string =>
  text.length <= KEEP ? text : `${text.slice(0, KEEP)}\n[cut: ${text.length} characters. Write large values to a file.]`;

/** A Node process that keeps values and functions from one cell to the next, until it is stopped or a cell hangs. */
export class Cells {
  private child?: ChildProcess;
  private ended = false;
  private last: Promise<unknown> = Promise.resolve();
  private readonly cwd: string;
  constructor(cwd: string) {
    this.cwd = cwd;
  }

  /** Cells run one after another, also when the model asks for several at once. */
  run(code: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    const result = this.last.then(() => this.evaluate(code, timeoutMs, signal));
    this.last = result.catch(() => {});
    return result;
  }

  /** Ends the shell commands of a cell too: they are in its process group. */
  stop(): void {
    const pid = this.child?.pid;
    this.child = undefined;
    if (!pid) return;
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  private start(): ChildProcess {
    this.ended = false;
    const child = fork(fileURLToPath(import.meta.url), { cwd: this.cwd, execPath: nodePath(), stdio: "ignore", detached: true });
    // Work a cell left behind can end the process between two cells.
    const gone = () => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ended = true;
    };
    return child.on("exit", gone).on("error", gone);
  }

  private evaluate(code: string, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    const note = this.ended ? "The cell process ended after the last cell. Values from earlier cells are gone.\n" : "";
    const child = (this.child ??= this.start());
    return new Promise((resolve, reject) => {
      let output = note;
      const finish = (end: string, error?: string) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        child.off("message", receive).off("exit", exit).off("error", exit);
        const text = [shorten(output.slice(-KEEP)).trimEnd(), shorten(error ?? end)].filter(Boolean).join("\n");
        if (error === undefined) resolve(text);
        else reject(new Error(text));
      };
      const receive = (reply: Reply) => {
        if ("output" in reply) output += reply.output;
        else if ("error" in reply) finish("", reply.error);
        else finish(reply.value);
      };
      const lost = (why: string) => {
        this.stop();
        this.ended = false;
        finish("", `${why}. Values from earlier cells are gone.`);
      };
      const exit = () => lost("The cell process ended");
      const abort = () => lost("Cancelled");
      const timer = setTimeout(() => lost(`No result in ${timeoutMs / 1000} s`), timeoutMs);
      signal?.addEventListener("abort", abort);
      child.on("message", receive).on("exit", exit).on("error", exit).send(code);
    });
  }
}

export default function cell(pi: Pick<ExtensionAPI, "on" | "registerTool">): void {
  let cells: Cells | undefined;
  pi.on("session_shutdown", () => cells?.stop());
  pi.registerTool({
    name: "js",
    label: "JavaScript",
    description:
      "Run JavaScript in a Node process that stays alive: variables and functions of one call are there in the next. " +
      "Top-level await works. Use require(...) for modules, fetch for the network and sh(command) for a shell command, " +
      "which resolves to {code, out, err}; sh(command, ms) limits its time. console.log and the last value are returned.",
    promptSnippet: "Run JavaScript with state kept between calls",
    promptGuidelines: ["Use js with Promise.all to run several commands or requests at once."],
    parameters: {
      type: "object",
      properties: {
        code: { type: "string" },
        timeout: { type: "number", description: "Seconds, 60 by default. A cell that runs out of time loses all state" },
      },
      required: ["code"],
    } as never,
    async execute(_id, { code, timeout = 60 }: { code: string; timeout?: number }, signal, _update, ctx) {
      cells ??= new Cells(ctx.cwd);
      return { content: [{ type: "text", text: await cells.run(code, timeout * 1000, signal) }], details: {} };
    },
  });
}

function serveCells(): void {
  const send = (reply: Reply) => process.send?.(reply);
  const write = (text: string | Uint8Array) => {
    send({ output: String(text) });
    return true;
  };
  process.stdout.write = write;
  process.stderr.write = write;
  Object.assign(globalThis, {
    require: createRequire(join(process.cwd(), "cell.js")),
    sh: (command: string, timeoutMs = 600_000) => run(["/bin/bash", "-c", command], {}, timeoutMs),
  });
  const session = new Session();
  session.connect();
  // A promise a cell left behind must not take the kept values down with it.
  process.on("unhandledRejection", (error) => write(`Unhandled rejection: ${inspect(error)}\n`));
  process.on("disconnect", () => process.kill(-process.pid, "SIGKILL"));
  process.on("message", async (expression: string) => {
    const names = { replMode: true, awaitPromise: true, objectGroup: "cell" } as const;
    try {
      const { result, exceptionDetails: problem } = await session.post("Runtime.evaluate", { expression, ...names });
      if (problem) send({ error: problem.exception?.description ?? String(problem.exception?.value ?? problem.text) });
      else send({ value: await shown(session, result) });
    } catch (error) {
      send({ error: String(error) });
    }
  });
}

/** The value as Node prints it. It is handed over through a global because the inspector only gives a reference. */
async function shown(session: Session, result: { type: string; value?: unknown; objectId?: string; description?: string }) {
  if (result.type === "undefined") return "";
  if (!result.objectId) return result.type === "string" ? String(result.value) : (result.description ?? String(result.value));
  const holder: { value?: unknown } = {};
  Object.defineProperty(globalThis, "__cellResult", { configurable: true, set: (value) => (holder.value = value) });
  const functionDeclaration = "function () { globalThis.__cellResult = this; }";
  await session.post("Runtime.callFunctionOn", { objectId: result.objectId, functionDeclaration });
  await session.post("Runtime.releaseObjectGroup", { objectGroup: "cell" });
  return inspect(holder.value, { depth: 4, maxArrayLength: 200 });
}

if (import.meta.main) serveCells();
