import type { Principal, Resource } from "./model.ts";

function matches(selectors: string[], test: (key: string, value: string) => boolean): boolean {
  let hit = false;
  for (const s of selectors) {
    const neg = s.startsWith("!");
    const body = neg ? s.slice(1) : s;
    const ok = body === "*" || body.split("&").every((part) => {
      const not = part.startsWith("!");
      const p = not ? part.slice(1) : part;
      const i = p.indexOf(":");
      return i > 0 && test(p.slice(0, i), p.slice(i + 1)) !== not;
    });
    if (ok && neg) return false;
    if (ok) hit = true;
  }
  return hit;
}

export function matchSubject(selectors: string[], p: Principal, channel?: string): boolean {
  return matches(selectors, (k, v) =>
    (k === "channel" && channel === v) || (k === "id" && p.id === v) || (k === "kind" && p.kind === v) || (k === "role" && p.role === v) || (k === "level" && p.level === v));
}

export function matchResource(selectors: string[], r: Resource): boolean {
  return matches(selectors, (k, v) =>
    (k === "type" && r.type === v) ||
    (k === "id" && r.id === v) ||
    (k === "repo" && r.type === "repo" && r.id.toLowerCase() === v.toLowerCase()) ||
    (k === "project" && r.project === v) ||
    (k === "attr" && Boolean(r.attrs?.[v])));
}

export function matchAction(patterns: string[], action: string): boolean {
  return patterns.some((p) => p === "*" || p === action || (p.endsWith(".*") && action.startsWith(p.slice(0, -1))));
}
