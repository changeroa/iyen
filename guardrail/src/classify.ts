import type { Resource } from "./model.ts";

export interface Classified {
  action: string;
  resource: Resource;
  command: string;
}

export function repoResource(full: string | undefined): Resource {
  if (!full) return { type: "repo", id: "unknown" };
  const id = full.replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  return { type: "repo", id, project: id.split("/").pop()?.toLowerCase() };
}

export function tokenize(line: string): string[] {
  const out: string[] = [];
  let cur = "", quote = "", any = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && i + 1 < line.length) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') { quote = c; any = true; }
    else if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ""; any = false; }
    else if (c === "\\" && i + 1 < line.length) cur += line[++i];
    else cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

export function splitShell(script: string): string[][] {
  return script
    .split(/\n|&&|\|\||;|\|/)
    .map((s) => tokenize(s.trim()).filter((t) => !/^[A-Z_][A-Z0-9_]*=/.test(t)))
    .map((argv) => {
      while (argv.length && ["sudo", "exec", "command", "env", "time", "nohup", "then", "do", "else"].includes(argv[0])) argv = argv.slice(1);
      return argv;
    })
    .filter((a) => a.length);
}

const flag = (argv: string[], ...names: string[]) => {
  for (let i = 0; i < argv.length; i++) {
    for (const n of names) {
      if (argv[i] === n) return argv[i + 1];
      if (argv[i].startsWith(n + "=")) return argv[i].slice(n.length + 1);
    }
  }
  return undefined;
};
const bin = (s: string) => s.split("/").pop() ?? s;

const TEMP = /^(\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\$\{?TMPDIR|\$\{?tmp|\$\{?TMP)|(^|\/)(node_modules|dist|build|\.cache|coverage)\/?$/;
const POST_URL = /^https:\/\/(hooks\.slack\.com\/|slack\.com\/api\/chat\.(post|update)|discord(app)?\.com\/api\/(webhooks|channels\/\d+\/messages))/;

const MONEY_URL = /(\/registrar\/domains\/[^\s/]+\/(register|transfer)|\/billing\/|\/subscriptions\b|\/ai-gateway\/.*credit|\/credits?\/(purchase|top-?up)|\/payment_intents|\/charges\b)/i;

export function classifyArgv(argv: string[], defaultRepo?: string): Classified[] {
  const command = argv.join(" ");
  const [b0, a1, a2, a3] = [bin(argv[0] ?? ""), argv[1], argv[2], argv[3]];
  const repo = () => repoResource(flag(argv, "-R", "--repo") ?? defaultRepo);
  const out: Classified[] = [];
  const add = (action: string, resource: Resource) => out.push({ action, resource, command });

  if (b0 === "gh") {
    if (a1 === "pr" && a2 === "merge") add("repo.merge", repo());
    else if (a1 === "repo" && a2 === "delete") add("repo.delete", repoResource(a3 && !a3.startsWith("-") ? a3 : defaultRepo));
    else if (a1 === "release" && a2 === "delete") add("repo.delete", repo());
    else if (a1 === "api") {
      const method = (flag(argv, "-X", "--method") ?? "GET").toUpperCase();
      const path = argv.slice(2).find((t) => /^\/?repos\//.test(t)) ?? "";
      const m = /repos\/([^/]+\/[^/?]+)/.exec(path);
      const r = repoResource(m?.[1] ?? defaultRepo);
      if (method === "PUT" && /\/pulls\/\d+\/merge/.test(path)) add("repo.merge", r);
      else if (method === "DELETE" && /\/git\/refs\//.test(path)) add("branch.delete", { ...r, type: "branch" });
      else if (method === "DELETE" && /^\/?repos\/[^/]+\/[^/?]+\/?$/.test(path)) add("repo.delete", r);
    }
    else if (a1 === "release" && a2 === "create") add("release.publish", repo());
    else if ((a1 === "issue" && (a2 === "comment" || a2 === "create")) || (a1 === "pr" && (a2 === "comment" || a2 === "review"))) add("post.external", { ...repo(), type: "post" });
  } else if (b0 === "rm") {
    const opts = argv.slice(1).filter((t) => /^-[a-zA-Z]+$/.test(t)).join("");
    const paths = argv.slice(1).filter((t) => !t.startsWith("-"));
    if (/[rR]/.test(opts) || argv.includes("--recursive"))
      for (const p of paths) if (!TEMP.test(p)) add("fs.delete", { type: "path", id: p });
  } else if (b0 === "slack-post" || ((b0 === "dori" || b0 === "hent") && argv.includes("send"))) {
    add("post.external", { type: "post", id: `${b0}:${flag(argv, "--channel", "--to") ?? "unknown"}` });
  } else if (b0 === "git" && argv.includes("push")) {
    const rest = argv.slice(argv.indexOf("push") + 1);
    if (rest.includes("--delete") || rest.includes("-d") || rest.some((t) => /^:[^/]/.test(t)))
      add("branch.delete", { ...repoResource(defaultRepo), type: "branch" });
  } else if (b0 === "wrangler" || (b0 === "npx" && bin(a1 ?? "") === "wrangler") || (b0 === "bunx" && bin(a1 ?? "") === "wrangler")) {
    const w = b0 === "wrangler" ? argv.slice(1) : argv.slice(2);
    const words = w.filter((t) => !t.startsWith("-"));
    const del = words.indexOf("delete");
    if (del >= 0 && !(words[0] === "secret" || words[0] === "versions")) {
      const kind = words.slice(0, del).join(".") || "worker";
      const name = words[del + 1] ?? flag(w, "--name") ?? "unknown";
      add("cloud.delete", { type: "cloud", id: `${kind}:${name}` });
    }
  } else if (b0 === "curl" || b0 === "http" || b0 === "xh") {
    const url = argv.find((t) => /^https?:\/\//.test(t)) ?? "";
    const method = (flag(argv, "-X", "--request") ?? (argv.some((t) => ["-d", "--data", "--data-raw", "--json", "-F"].includes(t)) ? "POST" : "GET")).toUpperCase();
    if (method !== "GET" && POST_URL.test(url)) add("post.external", { type: "post", id: url.replace(/\?.*/, "") });
    if (method !== "GET" && MONEY_URL.test(url)) add("pay", { type: "billing", id: url.replace(/\?.*/, "") });
    if (method === "DELETE" && /api\.cloudflare\.com\/client\/v4\//.test(url) && !MONEY_URL.test(url)) add("cloud.delete", { type: "cloud", id: url.replace(/\?.*/, "") });
  } else if (b0 === "stripe" && /^(payment_intents|charges|subscriptions|invoices)$/.test(a1 ?? "") && /^(create|pay|confirm)$/.test(a2 ?? "")) {
    add("pay", { type: "billing", id: `stripe:${a1}` });
  }
  return out;
}

export function shellFromCode(code: string): string {
  const out: string[] = [];
  const re = /`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g;
  for (let m; (m = re.exec(code)); ) out.push(m[1] ?? m[2] ?? m[3]);
  return out.join("\n");
}

// repoAt resolves the GitHub repo of a directory; `cd DIR` segments move the directory later commands run in,
// so `cd ~/work/x && gh pr merge 3` is judged against x's origin, not the session's cwd.
export function classifyShell(script: string, defaultRepo?: string, cwd?: string, repoAt?: (dir: string) => string | undefined): Classified[] {
  let dir = cwd, repo = defaultRepo;
  return splitShell(script).flatMap((argv) => {
    if (argv[0] === "cd" && argv[1] && repoAt) {
      const home = process.env.HOME ?? "";
      const target = argv[1].replace(/^~(?=\/|$)/, home);
      dir = target.startsWith("/") ? target : dir ? `${dir}/${target}` : target;
      repo = /\$/.test(target) ? undefined : repoAt(dir) ?? repo;
      return [];
    }
    return classifyArgv(argv, repo);
  });
}
