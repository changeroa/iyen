import assert from "node:assert/strict";
import { test } from "node:test";
import { enableOwnTools } from "./extension.ts";

test("the lead turns its own tools back on, and leaves the others as they are", () => {
  const tool = (name: string, path: string) => ({ name, sourceInfo: { path } });
  let active = ["read"];
  enableOwnTools(
    {
      getActiveTools: () => active,
      getAllTools: () => [tool("read", "<builtin:read>"), tool("remind", "/x/pi-lead/wake.ts"), tool("other", "/x/elsewhere/a.ts")] as never,
      setActiveTools: (names: string[]) => (active = names),
    },
    "/x/pi-lead",
  );
  assert.deepEqual(active, ["read", "remind"]);
});
