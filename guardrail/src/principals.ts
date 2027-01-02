import fs from "node:fs";
import { joinPoint } from "../../runtime/aspects/index.mjs";
import { privateFile, warn } from "../../runtime/aspects/personal.mjs";
import type { Level, Principal } from "./model.ts";

const OWNER: Principal = { id: "owner", kind: "human", level: "owner", slack: ["@owner"] };
const AGENTS: Principal[] = [
  { id: "iyen", kind: "lead", level: "agent" },
  ...["po", "pm", "plan", "design", "dev"].map((role): Principal => ({ id: `role:${role}`, kind: "role-bot", level: "agent", role })),
];

// What the private layer's guardrail/principals.json may give: {"principals": [{"id", "level", "slack": ["@role"],
// "channels": {"@channel-role": level}}], "guestWorkChannels": ["@channel-role"]}. Only the owner has the level owner.
const FILE = "guardrail/principals.json";
const GIVEN: Level[] = ["trusted", "owner-equivalent", "guest-worker", "guest"];
const ROLE = /^@[\w-]+$/;

function human(entry: any): Principal {
  const { id, level, slack = [], channels = {} } = entry ?? {};
  const taken = id === "guest" || [OWNER, ...AGENTS].some((p) => p.id === id);
  if (typeof id !== "string" || !/^[\w-]+$/.test(id) || taken) throw new Error(`principals: id ${JSON.stringify(id)} cannot be used`);
  if (![level, ...Object.values(channels)].every((given) => GIVEN.includes(given as Level))) throw new Error(`principals: ${id} has a level other than ${GIVEN.join("|")}`);
  if (![...slack, ...Object.keys(channels)].every((role) => typeof role === "string" && ROLE.test(role))) throw new Error(`principals: ${id} names a person or channel that is not an @role`);
  return { id, kind: "human", level, slack, channels };
}

let loaded: { file?: string; people: Principal[]; guestWork: Principal["channels"] } | undefined;
function configured() {
  const file = privateFile(FILE);
  if (loaded && loaded.file === file) return loaded;
  loaded = { file, people: [], guestWork: {} };
  if (!file) return loaded;
  try {
    const { principals = [], guestWorkChannels = [] } = JSON.parse(fs.readFileSync(file, "utf8"));
    const people = principals.map(human);
    if (!guestWorkChannels.every((role: unknown) => typeof role === "string" && ROLE.test(role))) throw new Error("guestWorkChannels: each must be an @role");
    loaded = { file, people, guestWork: Object.fromEntries(guestWorkChannels.map((role: string) => [role, "guest-worker"])) };
  } catch (error) {
    warn(`${file} cannot be used (${(error as Error).message}); only the owner has rights`);
  }
  return loaded;
}

// Inbound Slack IDs reach these functions as role names through guardrail.principal / guardrail.channel.
export const principal: (id: string) => Principal = joinPoint("guardrail.principal", (id: string) => principalOf(id));
function principalOf(id: string): Principal {
  const { file, people, guestWork } = configured();
  const known = [OWNER, ...people, ...AGENTS];
  const p = known.find((x) => x.id === id);
  if (p) return p;
  const guest: Principal = { id: "guest", kind: "human", level: "guest", channels: guestWork };
  if (id === "guest") return guest;
  if (id.startsWith("slack:")) {
    if (!file) warn(`setting missing: ${FILE} (principals, guestWorkChannels); only the owner has rights`);
    return known.find((x) => x.slack?.includes(id.slice(6))) ?? { ...guest, id };
  }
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
