import { basename } from "node:path";

export const IYEN_SPACE = "iyen";
// Each core keeps the app's spaces, tabs and splits in this document; a terminal labelled `herdr.space=<id>` is shown
// in that space. A space nobody named is called after its first terminal's folder (a worker in /tmp shows as "tmp"),
// so the iyen space is always written with its name.
const DOC = "herdr-app";
const WRITE_TRIES = 3;

class RpcError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

type Space = { readonly id?: unknown; readonly name?: unknown; readonly folder?: unknown };
type Doc = { readonly value: { readonly spaces?: readonly Space[] } | null; readonly version: number };

async function call(hc: string, method: string, params: Record<string, unknown>): Promise<unknown> {
  const proc = Bun.spawn([hc, "connect"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const hello = { jsonrpc: "2.0", id: 0, method: "hello", params: { generation: 1 } };
  proc.stdin.write(`${JSON.stringify(hello)}\n${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`);
  await proc.stdin.end();
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const reply = out
    .split("\n")
    .filter((line) => line.trim())
    .map(
      (line) =>
        JSON.parse(line) as { id?: unknown; result?: unknown; error?: { message?: string; data?: { kind?: string } } },
    )
    .find((message) => message.id === 1);
  if (!reply) throw new Error(`hc connect ${method}: no reply (exit ${code}) ${err.trim().slice(0, 200)}`);
  if (reply.error) {
    const kind = reply.error.data?.kind ?? "error";
    throw new RpcError(kind, `hc ${method}: ${reply.error.message ?? kind}`);
  }
  return reply.result;
}

/**
 * The id of the iyen space on a machine's core (`on`: an hc machine name; omitted: the core `hc` talks to), creating it
 * when missing. A space named "iyen" is reused; an unnamed one shown as "iyen" (its folder) is named and reused, so the
 * app never shows two. A write that raced another client is re-read and retried.
 */
export async function ensureIyenSpace(
  hc: string,
  on?: string,
): Promise<{ readonly id: string; readonly created: boolean }> {
  const where = on === undefined ? {} : { on };
  for (let attempt = 1; ; attempt++) {
    const doc = (await call(hc, "doc.get", { name: DOC, ...where })) as Doc;
    const spaces = doc.value?.spaces ?? [];
    const named = spaces.find((space) => space.name === IYEN_SPACE && typeof space.id === "string");
    if (named) return { id: named.id as string, created: false };
    const shown = spaces.find(
      (space) =>
        space.name === "" &&
        typeof space.id === "string" &&
        typeof space.folder === "string" &&
        basename(space.folder) === IYEN_SPACE,
    );
    const id = shown ? (shown.id as string) : `sp${crypto.randomUUID().replaceAll("-", "")}`;
    const next = shown
      ? spaces.map((space) => (space === shown ? { ...space, name: IYEN_SPACE } : space))
      : [...spaces, { folder: "", id, name: IYEN_SPACE, tabs: [] }];
    try {
      await call(hc, "doc.set", { name: DOC, ...where, value: { ...doc.value, spaces: next }, version: doc.version });
      return { id, created: !shown };
    } catch (e) {
      if (!(e instanceof RpcError && e.kind === "conflict") || attempt >= WRITE_TRIES) throw e;
    }
  }
}
