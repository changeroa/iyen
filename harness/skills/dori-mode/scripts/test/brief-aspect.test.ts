import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { renderBrief } from "../src/brief-aspect.ts";

const ASPECTS = fileURLToPath(new URL("../../../../../runtime/aspects/index.mjs", import.meta.url));
const EXAMPLE = fileURLToPath(new URL("../../../../../private.example", import.meta.url));
const dirs: string[] = [];
const savedPrivateDir = process.env["IYEN_PRIVATE_DIR"];
afterEach(async () => {
  if (savedPrivateDir === undefined) delete process.env["IYEN_PRIVATE_DIR"];
  else process.env["IYEN_PRIVATE_DIR"] = savedPrivateDir;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("a brief is unchanged when no aspects are installed", async () => {
  // Given
  const dir = await mkdtemp(join(tmpdir(), "brief-aspect-"));
  dirs.push(dir);
  // When
  const brief = await renderBrief("Report to {{@owner-dm:slack}}.", join(dir, "missing.mjs"));
  // Then
  expect(brief).toBe("Report to {{@owner-dm:slack}}.");
});

test("an installed join point table rewrites the brief through brief.render", async () => {
  // Given
  const dir = await mkdtemp(join(tmpdir(), "brief-aspect-"));
  dirs.push(dir);
  const table = join(dir, "index.mjs");
  await writeFile(
    table,
    "export const joinPoint=(name,fn)=>text=>name==='brief.render'?fn(text).toUpperCase():fn(text);\n",
  );
  // When
  const brief = await renderBrief("lane brief", table);
  // Then
  expect(brief).toBe("LANE BRIEF");
});

test("the runtime personal aspect expands role tokens from the private dir", async () => {
  // Given
  process.env["IYEN_PRIVATE_DIR"] = EXAMPLE;
  // When
  const brief = await renderBrief("Post to {{@board-channel:slack}}, not {{@nobody:slack}}.", ASPECTS);
  // Then
  expect(brief).toBe("Post to C0TESTBOARD, not {{@nobody:slack}}.");
});
