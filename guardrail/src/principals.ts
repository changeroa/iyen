import { joinPoint } from "../../runtime/aspects/index.mjs";
import type { Principal } from "./model.ts";

// #대화방: the one channel where 승우님 acts with the owner's authority and guests may request work (2026-12-07).
export const DAEHWABANG = "@daehwabang-channel";

export const PRINCIPALS: Principal[] = [
  { id: "owner", kind: "human", level: "owner", slack: ["@owner"] },
  { id: "seungwoo", kind: "human", level: "trusted", slack: ["@seungwoo"], channels: { [DAEHWABANG]: "owner-equivalent" } },
  { id: "seongsu", kind: "human", level: "trusted", slack: ["@seongsu"] },
  { id: "guest", kind: "human", level: "guest", channels: { [DAEHWABANG]: "guest-worker" } },
  { id: "iyen", kind: "lead", level: "agent" },
  ...["po", "pm", "plan", "design", "dev"].map((role): Principal => ({ id: `role:${role}`, kind: "role-bot", level: "agent", role })),
];

// Inbound Slack IDs reach these functions as role names through guardrail.principal / guardrail.channel.
export const principal: (id: string) => Principal = joinPoint("guardrail.principal", (id: string) => principalOf(id));
function principalOf(id: string): Principal {
  // A machine that has not changed yet still says the former id (IYEN-307); removed once every machine has changed.
  if (id === "iyeon") id = "iyen";
  const p = PRINCIPALS.find((x) => x.id === id);
  if (p) return p;
  if (id.startsWith("slack:")) return PRINCIPALS.find((x) => x.slack?.includes(id.slice(6))) ?? { ...principal("guest"), id };
  if (id.startsWith("lane:")) return { id, kind: "lane", level: "agent" };
  if (id.startsWith("role:")) return { id, kind: "role-bot", level: "agent", role: id.slice(5) };
  return { id, kind: "lane", level: "agent" };
}

// The principal as seen in one channel: its level for that channel, or its global level.
export const inChannel: (p: Principal, channel?: string) => Principal = joinPoint("guardrail.channel", (p: Principal, channel?: string) => levelIn(p, channel));
function levelIn(p: Principal, channel?: string): Principal {
  const level = channel ? p.channels?.[channel] : undefined;
  return level ? { ...p, level } : p;
}
