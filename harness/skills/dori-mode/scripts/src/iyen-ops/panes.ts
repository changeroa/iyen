import { hcLs } from "./hc.ts";

export const name = "panes";
export const summary = "hc terminals mapped to windows";

function pad(s: string, n: number): string {
  if (s.length >= n) return s;
  return s + " ".repeat(n - s.length);
}

export async function run(args: string[]): Promise<number> {
  const all = args.includes("--all");
  const terms = await hcLs();

  const rows = terms
    .filter((t) => all || t.where || t.name === "lead" || t.name === "pi-migrate")
    .sort((a, b) => (a.where ?? "~").localeCompare(b.where ?? "~"));

  console.log(`${pad("where", 16)}${pad("addr", 14)}${pad("name", 14)}${pad("state", 10)}${pad("fg", 14)}status`);
  console.log("─".repeat(78));
  for (const t of rows) {
    const where = t.where ?? "(none)";
    const s = t.status ?? {};
    const st = `${s.app ?? "-"}:${s.state ?? "-"}`;
    console.log(
      `${pad(where, 16)}${pad(t.address, 14)}${pad(t.name ?? "-", 14)}${pad(t.state ?? "-", 10)}${pad(t.foreground?.name ?? "-", 14)}${st}`,
    );
  }
  if (rows.length === 0) console.log("(no matching terminals)");
  return 0;
}
