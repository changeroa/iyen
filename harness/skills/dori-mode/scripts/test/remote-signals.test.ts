import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { remoteHost } from "../src/remote-signals.ts";
import { run } from "../src/run.ts";
import { checkSignal } from "../src/signals.ts";
import { farLane } from "./remote-world.ts";

test("a signal means the same on the lane's machine as on the lead's", async () => {
  const s = await farLane("merged acme/app#1");
  try {
    const content = Buffer.from([0xff, 0x00, 0x0a, 0x0a]);
    writeFileSync(join(s.work, "raw.bin"), content);
    writeFileSync(join(s.work, "n.json"), '{"n":3,"list":["a","b"],"ko":"절반"}\n');
    writeFileSync(join(s.work, "bad.json"), "{");
    writeFileSync(join(s.far.home, "in home.txt"), "x");
    const sha = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    const host = remoteHost(s.deps, s.far.outbox, s.work);
    const literal = ["$(id)", "`id`", "it's", 'a "b"', "two\nlines\n", "절반 끝", "", "~", "*", "-n", "\\n"];
    for (const [signal, ok] of [
      ["file n.json", true],
      ["file gone/../n.json json:.n=3", true],
      ['file n.json json:.n="3"', false],
      ['file n.json json:.list.1="b"', true],
      ['file n.json json:.ko="절반"', true],
      ["file n.json json:.none=1", false],
      ["file bad.json json:.n=3", false],
      [`file raw.bin sha256=${sha}`, true],
      [`file n.json sha256=${sha}`, false],
      [`file "${s.work}/n.json"`, true],
      ['file "~/in home.txt"', true],
      ["file ~", false],
      ["file qa", false],
      ["file nowhere/x.json json:.n=3", false],
      ["file n.json/x", false],
      ['command ["pwd"] stdout~"/far home/work$"', true],
      ['command ["cat","n.json"] stdout~"^{.*}$"', true],
      ['command ["cat","n.json"] stdout~"n\\":4"', false],
      ['command ["sh","-c","echo broken >&2; exit 5"]', false],
      ['command ["sh","-c","exit 124"]', false],
      [
        `command ${JSON.stringify(["printf", "<%s>", ...literal.filter((w) => w !== "")])} stdout~"^<\\\\$\\\\(id\\\\)><\`id\`>"`,
        true,
      ],
    ] as const) {
      const here = await checkSignal(signal, run, { cwd: s.work, home: s.far.home });
      const there = await checkSignal(signal, s.deps.run, { host });
      expect([signal, here.ok]).toEqual([signal, ok]);
      const same = there.detail.replace(" (on the lane's machine)", "").replace("~", s.far.home);
      expect([signal, there.ok, same]).toEqual([signal, here.ok, here.detail]);
    }
    const said = (await host.command(["printf", "%s|", ...literal])).out;
    expect(said).toBe(`${literal.join("|")}|`);
    expect(await host.command(["no-such-program-xyz"])).toMatchObject({ code: 127 });
    // Only the three fixed scripts need quoting on the way; whatever comes from a Done line is a plain word.
    const words = new Set(s.hub.calls("--timeout").flatMap((args) => args.slice(args.indexOf("--"))));
    const scripts = [...words].filter((word) => !/^[\w+/=-]*$/.test(word));
    expect(scripts).toHaveLength(3);
    for (const script of scripts) expect(script).toMatch(/^[ -&(-~]+$/);
  } finally {
    s.state.done();
  }
});

test("a missing file, an unreadable one and a machine that cannot be reached are three answers", async () => {
  const s = await farLane("merged acme/app#1");
  const locked = join(s.work, "locked");
  try {
    mkdirSync(locked);
    writeFileSync(join(locked, "in.json"), "{}");
    writeFileSync(join(s.work, "secret.json"), "{}");
    chmodSync(join(s.work, "secret.json"), 0);
    chmodSync(locked, 0);
    const io = { host: remoteHost(s.deps, s.far.outbox, s.work) };
    const check = (signal: string) => checkSignal(signal, s.deps.run, io);
    expect(await check("file none.json json:.a=1")).toEqual({
      ...{ signal: "file none.json json:.a=1", ok: false },
      detail: `missing: ${s.work}/none.json (on the lane's machine)`,
    });
    for (const signal of [
      "file secret.json json:.a=1",
      `file secret.json sha256=${"0".repeat(64)}`,
      "file locked/in.json",
    ]) {
      const { ok, detail, unreached } = await check(signal);
      expect([ok, unreached]).toEqual([false, undefined]);
      expect(detail).toMatch(/^unreadable: .*[Pp]ermission denied/);
    }
    s.hub.down();
    for (const signal of ["file none.json", 'command ["true"]'])
      expect(await check(signal)).toMatchObject({
        ok: false,
        unreached: true,
        detail: "not checkable now: unavailable",
      });
  } finally {
    chmodSync(locked, 0o700);
    s.state.done();
  }
});

test("what is over the 8 MB hc exec keeps is never judged by its first part", async () => {
  const s = await farLane("merged acme/app#1");
  try {
    const big = `{"n":3,"pad":"${"x".repeat(9 << 20)}"}`;
    writeFileSync(join(s.work, "big.json"), big);
    const sha = new Bun.CryptoHasher("sha256").update(big).digest("hex");
    const io = { host: remoteHost(s.deps, s.far.outbox, s.work) };
    const check = (signal: string) => checkSignal(signal, s.deps.run, io);
    expect((await check(`file big.json sha256=${sha}`)).ok).toBe(true);
    expect((await check('command ["cat","big.json"]')).ok).toBe(true);
    for (const signal of ["file big.json json:.n=3", 'command ["cat","big.json"] stdout~"n"']) {
      const { ok, detail, unreached } = await check(signal);
      expect([ok, unreached]).toEqual([false, undefined]);
      expect(detail).toContain("8 MB");
    }
  } finally {
    s.state.done();
  }
});

test("a command has the PATH of the machine's login shell, and a profile neither adds output nor passes for the command", async () => {
  const s = await farLane("merged acme/app#1");
  try {
    const profile = join(s.far.home, ".bash_profile");
    mkdirSync(join(s.far.home, "bin"));
    writeFileSync(join(s.far.home, "bin/lane-tool"), "#!/bin/sh\necho tool ran\n", { mode: 0o755 });
    const check = (signal: string) =>
      checkSignal(signal, s.deps.run, { host: remoteHost(s.deps, s.far.outbox, s.work) });
    writeFileSync(profile, 'echo hello; echo oops >&2; cd /; PATH="$HOME/bin:$PATH"\n');
    expect(await check('command ["lane-tool"] stdout~"^tool ran$"')).toMatchObject({ ok: true });
    expect((await check('command ["false"]')).detail).toBe("exit 1: no output");
    writeFileSync(profile, "exit 0\n");
    expect(await check('command ["false"]')).toMatchObject({ ok: false, unreached: true });
  } finally {
    s.state.done();
  }
});
