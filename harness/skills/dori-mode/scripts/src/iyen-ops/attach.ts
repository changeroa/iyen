import { existingLead } from "./connection.ts";
import { hcAttach } from "./hc.ts";

export const name = "attach";
export const summary = "Connect to the existing registered lead (never start or register one)";

export async function run(args: string[]): Promise<number> {
  if (args.length > 1 || args[0]?.startsWith("-")) {
    console.error("iyen attach [기존 hc 터미널 주소]");
    return 2;
  }
  try {
    // Keep the existing explicit-terminal form; no-argument attachment always resolves the registered lead.
    const target = args[0] ?? (await existingLead());
    const code = await hcAttach(target);
    if (code !== 0) console.error(`리드 터미널 접속 실패 (${target}). 리드 등록·실행 상태는 바꾸지 않았어요`);
    return code;
  } catch (error) {
    console.error(`iyen attach: ${(error as Error).message}`);
    return 2;
  }
}
