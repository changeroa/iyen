import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

// The paths are read from HOME when the modules load, so HOME is set before the import.
const home = mkdtempSync(join(tmpdir(), "pi-prompt-"));
process.env.HOME = home;
process.env.DORI_CONFIG = join(home, "config.json");
after(() => rmSync(home, { recursive: true, force: true }));
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), text);
};
put("config.json", JSON.stringify({ leadMemory: join(home, "memory") }));
for (const name of ["IDENTITY", "SOUL", "USER"]) put(`.dori/memory/core/${name}.md`, name);
put("memory/system/persona.md", "persona");
const skill = ".agents/skills/dori-mode/SKILL.md";
const { default: prompt, leadSection } = await import("./prompt.ts");

function start() {
  const handlers: Record<string, (event: any) => void> = {};
  const entries: unknown[] = [];
  prompt({
    on: (name: string, handler: (event: any) => void) => void (handlers[name] = handler),
    appendEntry: (type: string, data: unknown) => void entries.push([type, data]),
  } as never);
  handlers.session_start?.({});
  return entries;
}

test("a lead start puts the skill in the prompt and records that it was read", () => {
  put(skill, "# Dori mode rules");

  const entries = start();

  const sha256 = createHash("sha256").update("# Dori mode rules").digest("hex");
  assert.deepEqual(entries, [["dori_skill_read", { path: join(home, skill), sha256 }]]);
  assert.match(leadSection(), /# Dori mode rules/);
});

test("LEAD.md comes after the skill and is declared to win over it", () => {
  put(skill, "# Dori mode rules");

  const section = leadSection();

  const body = section.indexOf("# Dori mode rules");
  const rules = section.indexOf(readFileSync(new URL("../LEAD.md", import.meta.url), "utf8").split("\n")[0]!);
  assert.ok(body !== -1 && body < rules);
  const preface = section.slice(0, body);
  assert.match(preface, /LEAD\.md와 다르면 LEAD\.md를 따릅니다/);
  assert.match(preface, /이름 묻기, 설치, 온보딩은 이미 끝났으니 하지 않습니다/);
});

test("a missing skill is recorded and named without stopping the lead", () => {
  rmSync(join(home, skill), { force: true });

  const entries = start();

  assert.deepEqual(entries, [["dori_skill_read", { path: join(home, skill), sha256: null }]]);
  assert.ok(leadSection().includes(`읽지 못했습니다: ${join(home, skill)}`));
});

test("the installed LEAD.md, which policy-sync writes, is read before the checkout's", () => {
  put(".dori/runtime/LEAD.md", "installed rules");

  assert.match(leadSection(), /installed rules/);
});
