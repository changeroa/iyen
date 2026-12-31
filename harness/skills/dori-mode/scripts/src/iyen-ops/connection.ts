import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

interface Connection {
  machine: string;
  home?: string;
}

/** This file marks a connection-only installation, even while the host or lead is down. */
const connectionPath = () => process.env["IYEN_CONNECTION_CONFIG"] ?? join(homedir(), ".config/iyen/connection.json");

export async function readConnection(): Promise<Connection | null> {
  let text: string;
  try {
    text = await readFile(connectionPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("접속용 설정을 읽지 못했어요. 아무것도 바꾸지 않았어요");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("접속용 설정 JSON을 해석하지 못했어요. 아무것도 바꾸지 않았어요");
  }
  if (
    !value ||
    typeof value !== "object" ||
    !("machine" in value) ||
    typeof value.machine !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value.machine) ||
    ("home" in value && (typeof value.home !== "string" || !value.home.startsWith("/")))
  )
    throw new Error("접속용 설정에는 hc machine 별칭과 선택적인 절대 경로 home이 필요해요");
  return value as Connection;
}

interface Probe {
  state: "live" | "off" | "error";
  address?: string;
  reason?: string;
}

export async function existingLead(): Promise<string> {
  const connection = await readConnection();
  const source = await readFile(
    new URL("../../../../../../runtime/pi-lead/connection-probe.mjs", import.meta.url),
    "utf8",
  );
  const argv = connection
    ? [
        "exec",
        "--on",
        connection.machine,
        "--timeout",
        "25",
        ...(connection.home ? ["--env", `IYEN_HOME=${connection.home}`] : []),
        "--",
        "node",
        "--input-type=module",
        "-e",
        source,
      ]
    : ["--input-type=module", "-e", source];
  const program = connection ? "hc" : "node";
  const probe = await new Promise<Probe>((resolve, reject) => {
    execFile(program, argv, { timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
      let value: Probe | undefined;
      try {
        value = JSON.parse(stdout) as Probe;
      } catch {
        /* Not a valid probe response. */
      }
      if (value?.state === "error") {
        const reasons: Record<string, string> = {
          hc: "hc 터미널 조회",
          process: "프로세스 생존 조회",
          config: "호스트 설정·lease 읽기",
          registration: "리드 등록 확인",
        };
        return reject(
          new Error(
            `리드 호스트 연결·조회 실패: ${reasons[value.reason ?? ""] ?? "호스트 상태 조회"}. 아무것도 바꾸지 않았어요`,
          ),
        );
      }
      if (error)
        return reject(
          new Error(
            connection
              ? `리드 호스트 연결·조회 실패 (${connection.machine}). hc 연결과 호스트의 node·등록을 확인해 주세요`
              : "리드 조회 실패: node 실행과 로컬 등록을 확인해 주세요",
          ),
        );
      try {
        if (
          !value ||
          (value.state !== "off" && (value.state !== "live" || typeof value.address !== "string" || !value.address))
        )
          throw new Error("invalid response");
        resolve(value);
      } catch {
        reject(new Error("리드 조회 실패: 올바른 상태 응답을 받지 못했어요"));
      }
    });
  });
  if (probe.state === "off") throw new Error("리드가 꺼져 있어요. 새 리드를 띄우거나 등록을 바꾸지 않았어요");
  const address = probe.address as string;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(address)) throw new Error("리드 조회 실패: 잘못된 터미널 주소예요");
  if (!connection) return address;
  // hc's remote address is relative to the client; never resolve a bare name on this machine.
  return `${connection.machine}/${address}`;
}
