import { INBOX_BIN, INBOX_DIR } from "./config.ts";
import { readText, sh } from "./io.ts";
import { join } from "node:path";

export const name = "inbox";
export const summary = "Inbox ops: list | show <id> | resend <id>";

export async function run(args: string[]): Promise<number> {
  const action = args[0] ?? "list";

  if (action === "list") {
    const r = await sh([INBOX_BIN, "list"]);
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return r.code;
  }

  if (action === "show") {
    const id = args[1];
    if (!id) {
      console.error("iyen inbox show <id>");
      return 2;
    }
    const path = join(INBOX_DIR, `${id}.json`);
    const txt = await readText(path);
    if (txt === null) {
      console.error(`not found: ${path}`);
      return 1;
    }
    process.stdout.write(txt);
    if (!txt.endsWith("\n")) process.stdout.write("\n");
    return 0;
  }

  if (action === "resend") {
    const id = args[1];
    if (!id) {
      console.error("iyen inbox resend <id>");
      return 2;
    }
    const r = await sh([INBOX_BIN, "resend", "--event", id]);
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    return r.code;
  }

  console.error("iyen inbox <list | show <id> | resend <id>>");
  return 2;
}
