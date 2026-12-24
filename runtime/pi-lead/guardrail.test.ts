import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import guardrail from "./guardrail.ts";

const COMMAND = "rm -r /srv/work/data";

async function setup(t: TestContext, rules: string) {
  const dir = await mkdtemp(join(tmpdir(), "pi-guardrail-"));
  const before = { ...process.env };
  process.env.GUARDRAIL_RULES = join(dir, "rules.json");
  process.env.GUARDRAIL_STATE = dir;
  t.after(async () => {
    process.env = before;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "rules.json"), rules);
  const warnings: string[] = [];
  let handler: (event: object, ctx: object) => unknown = () => {};
  guardrail({ on: (_name: string, fn: typeof handler) => (handler = fn) } as never);
  return {
    warnings,
    call: (toolName: string, input: object) =>
      handler({ toolName, input }, { cwd: dir, ui: { notify: (text: string) => warnings.push(text) } }),
    log: () => readFile(join(dir, "violations.jsonl"), "utf8"),
  };
}

const rule = (stage: string) =>
  JSON.stringify({
    rules: [
      {
        id: "no-delete",
        actions: ["fs.delete"],
        subjects: ["kind:lead"],
        resources: ["*"],
        effect: "deny",
        source: "test",
        since: "2026-01-01",
        stage,
        message: "do not delete",
      },
    ],
  });

for (const [tool, input] of [
  ["bash", { command: COMMAND }],
  ["background", { command: COMMAND }],
  ["js", { code: `await sh("${COMMAND}")` }],
] as const) test(`an enforced rule blocks a ${tool} command, says why and logs it`, async (t) => {
  const h = await setup(t, rule("enforce"));
  const verdict = (await h.call(tool, input)) as { block: boolean; reason: string };
  assert.equal(verdict.block, true);
  assert.match(verdict.reason, /do not delete/);
  assert.match(await h.log(), /"rule":"no-delete","subject":"iyeon"/);
});

for (const stage of ["warn", "record"])
  test(`a rule in the ${stage} stage lets the command run, with a notice and a log line`, async (t) => {
    const h = await setup(t, rule(stage));
    assert.equal(await h.call("bash", { command: COMMAND }), undefined);
    assert.equal(h.warnings.length, 1);
    assert.match(await h.log(), /"rule":"no-delete"/);
  });

test("other tools and unguarded commands pass without a notice", async (t) => {
  const h = await setup(t, rule("enforce"));
  assert.equal(await h.call("read", { path: "/srv/work/data" }), undefined);
  assert.equal(await h.call("bash", { command: "ls /srv/work/data" }), undefined);
  assert.deepEqual(h.warnings, []);
});

test("a broken checker lets the command run, as it does for the OmO lead", async (t) => {
  const h = await setup(t, "not json");
  t.mock.method(console, "error", () => {});
  assert.equal(await h.call("bash", { command: COMMAND }), undefined);
});
