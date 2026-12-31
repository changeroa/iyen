import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { fetchHttp, type Http } from "./messenger/http.ts";
import type { Ran, Runner } from "./run.ts";
import { parseSignal, type Signal, SignalSyntaxError, splitDone } from "./signals-parse.ts";

/**
 * `unreached`: the lane's machine gave no answer, so the signal neither passed nor failed. `unqueried`: GitHub, npm or
 * the URL's server did not answer the question; the signal is not passing, but it may be live.
 */
export type Check = {
  readonly signal: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly unreached?: true;
  readonly unqueried?: true;
};

export type FileSeen = { readonly path: string } & (
  | { readonly state: "missing" }
  | { readonly state: "unreadable"; readonly why: string }
  | { readonly state: "read"; readonly sha256?: string; readonly text?: string }
);
/** The machine a lane's files are on. `cut`: only the first part of the output came back. */
export type SignalHost = {
  readonly command: (argv: readonly string[]) => Promise<Ran & { readonly cut?: boolean }>;
  readonly file: (path: string, want: { readonly sha256: boolean; readonly text: boolean }) => Promise<FileSeen>;
};

/** The machine could not be asked, which says nothing about the work. */
export class Unreached extends Error {}

/** `host` is absent for a lane whose files are here, in `cwd`. */
export type SignalIo = {
  readonly http?: Http;
  readonly cwd?: string;
  readonly home?: string;
  readonly host?: SignalHost;
};

export const COMMAND_TIMEOUT_MS = 120_000;

const publishedVersions = (out: string): unknown[] => {
  try {
    return [JSON.parse(out)].flat();
  } catch {
    return [];
  }
};

const resolvePath = (p: string, io: SignalIo): string => {
  const home = io.home ?? homedir();
  const expanded = p === "~" ? home : p.startsWith("~/") ? join(home, p.slice(2)) : p;
  return isAbsolute(expanded) ? expanded : join(io.cwd ?? process.cwd(), expanded);
};

const thisHost = (run: Runner, io: SignalIo): SignalHost => ({
  command: (argv) => run(argv, { ...(io.cwd ? { cwd: io.cwd } : {}), timeoutMs: COMMAND_TIMEOUT_MS }),
  file: async (named, want) => {
    const path = resolvePath(named, io);
    const f = Bun.file(path);
    if (!(await f.exists())) return { path, state: "missing" };
    try {
      return {
        ...{ path, state: "read" },
        ...(want.sha256 ? { sha256: new Bun.CryptoHasher("sha256").update(await f.arrayBuffer()).digest("hex") } : {}),
        ...(want.text ? { text: await f.text() } : {}),
      };
    } catch (e) {
      return { path, state: "unreadable", why: e instanceof Error ? e.message : String(e) };
    }
  },
});

const dig = (v: unknown, path: readonly (string | number)[]): { readonly found: boolean; readonly value: unknown } => {
  let cur = v;
  for (const k of path) {
    if (cur === null || typeof cur !== "object" || !(k in (cur as object))) return { found: false, value: undefined };
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return { found: true, value: cur };
};

const short = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 120);

export const checkSignal = async (signal: string, run: Runner, io: SignalIo = {}): Promise<Check> => {
  const s = signal.trim();
  try {
    return await judge(s, run, io);
  } catch (e) {
    if (!(e instanceof Unreached)) throw e;
    return { signal: s, ok: false, unreached: true, detail: `not checkable now: ${short(e.message)}` };
  }
};

const judge = async (s: string, run: Runner, io: SignalIo): Promise<Check> => {
  const host = io.host ?? thisHost(run, io);
  let sig: Signal;
  try {
    sig = parseSignal(s);
  } catch (e) {
    return { signal: s, ok: false, detail: e instanceof SignalSyntaxError ? e.message : String(e) };
  }
  const limit = { timeoutMs: COMMAND_TIMEOUT_MS };
  switch (sig.kind) {
    case "merged": {
      const r = await run(["gh", "pr", "view", sig.n, "--repo", sig.repo, "--json", "state,mergeCommit"], limit);
      const j = r.code === 0 ? (JSON.parse(r.out) as { state?: string; mergeCommit?: { oid?: string } | null }) : {};
      const sha = j.mergeCommit?.oid ?? "";
      return {
        signal: s,
        ok: j.state === "MERGED" && sha.length > 0,
        detail: j.state ? `${j.state} ${sha.slice(0, 10)}`.trim() : r.err || "no answer",
        ...(j.state ? {} : { unqueried: true }),
      };
    }
    case "closed": {
      const r = await run(["gh", "issue", "view", sig.n, "--repo", sig.repo, "--json", "state"], limit);
      const j = r.code === 0 ? (JSON.parse(r.out) as { state?: string }) : {};
      return {
        signal: s,
        ok: j.state === "CLOSED",
        detail: j.state ?? (r.err || "no answer"),
        ...(j.state ? {} : { unqueried: true }),
      };
    }
    case "published": {
      const r = await run(["npm", "view", `${sig.pkg}@${sig.version}`, "version", "--json"], limit);
      // npm 12 prints `version --json` as an array, older npm as a bare string.
      const ok = r.code === 0 && publishedVersions(r.out).includes(sig.version);
      return {
        signal: s,
        ok,
        detail: ok ? `registry has ${sig.pkg}@${sig.version}` : r.err || r.out || "not published",
        // E404 is the registry's answer that there is no such version.
        ...(r.code !== 0 && !`${r.out}${r.err}`.includes("E404") ? { unqueried: true } : {}),
      };
    }
    case "command": {
      const r = await host.command(sig.argv);
      if (r.code !== 0)
        return { signal: s, ok: false, detail: `exit ${r.code}: ${short(r.err || r.out) || "no output"}` };
      if (sig.stdout && r.cut)
        return { signal: s, ok: false, detail: `exit 0 but stdout is over the 8 MB that can be read back: print less` };
      if (sig.stdout && !sig.stdout.test(r.out))
        return {
          signal: s,
          ok: false,
          detail: `exit 0 but stdout does not match ${sig.stdout}: ${short(r.out) || "(empty)"}`,
        };
      return { signal: s, ok: true, detail: sig.stdout ? `exit 0, stdout matches ${sig.stdout}` : "exit 0" };
    }
    case "file": {
      const seen = await host.file(sig.path, { sha256: !!sig.sha256, text: !!sig.json });
      const { path } = seen;
      if (seen.state === "missing") return { signal: s, ok: false, detail: `missing: ${path}` };
      if (seen.state === "unreadable")
        return { signal: s, ok: false, detail: `unreadable: ${path}: ${short(seen.why)}` };
      const { sha256: got = "", text = "" } = seen;
      if (sig.sha256 && got !== sig.sha256)
        return { signal: s, ok: false, detail: `sha256 ${got.slice(0, 12)}… != ${sig.sha256.slice(0, 12)}…` };
      if (sig.json) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          return { signal: s, ok: false, detail: `not JSON: ${path}` };
        }
        const hit = dig(parsed, sig.json.path);
        const want = JSON.stringify(sig.json.value);
        if (!hit.found) return { signal: s, ok: false, detail: `no field .${sig.json.path.join(".")}` };
        if (JSON.stringify(hit.value) !== want)
          return {
            signal: s,
            ok: false,
            detail: `.${sig.json.path.join(".")} is ${short(JSON.stringify(hit.value))}, want ${want}`,
          };
      }
      return {
        signal: s,
        ok: true,
        detail: `present${sig.sha256 ? ", sha256 matches" : ""}${sig.json ? `, .${sig.json.path.join(".")} matches` : ""}`,
      };
    }
    case "url": {
      let res: { readonly status: number; readonly body: string };
      try {
        res = await (io.http ?? fetchHttp)({ method: "GET", url: sig.url });
      } catch (e) {
        return { signal: s, ok: false, unqueried: true, detail: `request failed: ${short(String(e))}` };
      }
      if (res.status !== sig.status)
        return {
          signal: s,
          ok: false,
          detail: `status ${res.status}, want ${sig.status}`,
          ...(res.status === 429 || res.status >= 500 ? { unqueried: true } : {}),
        };
      if (sig.body && !sig.body.test(res.body))
        return { signal: s, ok: false, detail: `status ${res.status} but body does not match ${sig.body}` };
      return { signal: s, ok: true, detail: `status ${res.status}${sig.body ? ", body matches" : ""}` };
    }
  }
};

export const checkDone = async (done: string, run: Runner, io: SignalIo = {}): Promise<Check[]> => {
  const parts = splitDone(done);
  if (!parts.length) return [{ signal: done, ok: false, detail: "empty Done line" }];
  return Promise.all(parts.map((p) => checkSignal(p, run, io)));
};

export const doneSyntaxErrors = (done: string): string[] => {
  const parts = splitDone(done);
  if (!parts.length) return ["(empty Done line)"];
  return parts.flatMap((p) => {
    try {
      parseSignal(p);
      return [];
    } catch (e) {
      return [`${p} -> ${e instanceof Error ? e.message : String(e)}`];
    }
  });
};
