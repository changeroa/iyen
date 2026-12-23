import { rm } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Delivery, Receipt } from "./mailbox.ts";

export type LeadState = "idle" | "busy";
type Request = { deliver: Delivery } | { state: true };
type Handlers = { deliver: (delivery: Delivery) => Receipt; state: () => LeadState };

export const socketPath = (dir: string): string => join(dir, "lead.sock");

/** The lead's side. The caller holds the lease, so a socket file already there was left by a dead lead. */
export async function serveLead(dir: string, handlers: Handlers): Promise<Server> {
  const path = socketPath(dir);
  await rm(path, { force: true });
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    createInterface({ input: socket }).on("line", (line) => {
      const request = JSON.parse(line) as Request;
      const answer = "deliver" in request ? handlers.deliver(request.deliver) : handlers.state();
      socket.end(`${JSON.stringify(answer)}\n`);
    });
  });
  const mask = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  } finally {
    process.umask(mask);
  }
  return server;
}

/** The dispatcher's side. "missing" means no answer; the request may still have arrived, so it is asked again. */
function ask<T>(dir: string, request: Request, timeoutMs: number): Promise<T | "missing"> {
  return new Promise((resolve) => {
    const socket = createConnection(socketPath(dir));
    const finish = (answer: T | "missing") => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeoutMs, () => finish("missing"));
    socket.on("error", () => finish("missing"));
    socket.on("close", () => finish("missing"));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    createInterface({ input: socket }).on("line", (line) => finish(JSON.parse(line) as T));
  });
}

export const leadLink = (dir: string, timeoutMs = 5_000) => ({
  deliver: (deliver: Delivery) => ask<Receipt>(dir, { deliver }, timeoutMs),
  state: () => ask<LeadState>(dir, { state: true }, timeoutMs),
});
export type LeadLink = ReturnType<typeof leadLink>;
