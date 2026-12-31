import type { HcTransport } from "./lane-events.ts";

/** `herdr-core connect` resolves the core endpoint itself (HC_SOCKET and config included). */
export const spawnHcTransport = (binary = "herdr-core"): HcTransport => {
  const child = Bun.spawn([binary, "connect"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  async function* lines() {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout as ReadableStream<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      let at = pending.indexOf("\n");
      while (at >= 0) {
        if (at) yield pending.slice(0, at);
        pending = pending.slice(at + 1);
        at = pending.indexOf("\n");
      }
    }
  }
  return {
    lines: lines(),
    write: (line) => {
      child.stdin.write(line);
      child.stdin.flush();
    },
    close: () => child.kill(),
  };
};
