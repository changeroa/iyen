// Thin wrappers around Bun.spawn and Bun.file so commands stay readable.
export interface ShResult {
  code: number;
  stdout: string;
  stderr: string;
}

export async function sh(cmd: string[], opts?: { env?: Record<string, string> }): Promise<ShResult> {
  try {
    const proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      ...(opts?.env ? { env: opts.env } : {}),
    });
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const code = await proc.exited;
    return { code, stdout, stderr };
  } catch (e) {
    return { code: 127, stdout: "", stderr: `spawn failed: ${(e as Error).message}` };
  }
}

export async function shInherit(cmd: string[]): Promise<number> {
  const proc = Bun.spawn(cmd, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return await proc.exited;
}

export async function readText(path: string): Promise<string | null> {
  const f = Bun.file(path);
  if (!(await f.exists())) return null;
  return await f.text();
}

export async function writeText(path: string, data: string): Promise<void> {
  await Bun.write(path, data);
}

export async function exists(path: string): Promise<boolean> {
  return await Bun.file(path).exists();
}

export function parseJsonSafe<T = unknown>(text: string | null): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
