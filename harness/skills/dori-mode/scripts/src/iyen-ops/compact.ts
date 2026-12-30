import { chmod, readFile, rename, stat, writeFile } from "node:fs/promises";
import { CONFIG } from "./config.ts";

export const name = "compact";
export const summary = "Read/change the compaction override (get | set <n> | unset)";

// The lead reads leadCompactAt from config.json when it starts (runtime/pi-lead/start.ts).
async function read(): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(CONFIG, "utf8"));
}

async function write(compactAt: number | null): Promise<number> {
  const config = await read();
  if ((config["leadCompactAt"] ?? null) === compactAt) {
    console.log("already in that state");
    return 0;
  }
  if (compactAt === null) delete config["leadCompactAt"];
  else config["leadCompactAt"] = compactAt;
  const next = `${CONFIG}.next`;
  const { mode } = await stat(CONFIG);
  await writeFile(next, `${JSON.stringify(config, null, 2)}\n`);
  await chmod(next, mode & 0o777);
  await rename(next, CONFIG);
  console.log(`changed ${CONFIG}\n\nTo apply, run:  iyen lead restart`);
  return 0;
}

export async function run(args: string[]): Promise<number> {
  const action = args[0] ?? "get";
  if (action === "get") {
    const value = (await read())["leadCompactAt"];
    console.log(
      typeof value === "number"
        ? `override: summarized at ${value} tokens  (${CONFIG})`
        : `pi default (no override)  (${CONFIG})`,
    );
    return 0;
  }
  if (action === "unset") return write(null);
  if (action === "set") {
    const raw = args[1];
    if (!raw) {
      console.error("iyen compact set <positive integer, e.g. 500000 or 500_000>");
      return 2;
    }
    const n = Number(raw.replace(/_/g, ""));
    if (!Number.isSafeInteger(n) || n <= 0 || n >= 1_000_000) {
      console.error(`invalid number: ${raw}`);
      return 2;
    }
    return write(n);
  }
  console.error("iyen compact <get | set <n> | unset>");
  return 2;
}
