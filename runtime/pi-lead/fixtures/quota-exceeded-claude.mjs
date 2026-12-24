#!/usr/bin/env node
// Stands in for the Claude Code executable: answers the Agent SDK handshake, then reports a used-up plan limit.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const session_id = "00000000-0000-4000-8000-000000000001";
const reason = "You've hit your limit · resets 6pm (Asia/Seoul)";
const emit = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    const response = { commands: [], models: [], account: {} };
    emit({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
  }
  if (message.type !== "user") continue;
  if (process.env.QUOTA_CALLS) appendFileSync(process.env.QUOTA_CALLS, "call\n");
  emit({
    type: "rate_limit_event",
    rate_limit_info: { status: "rejected", overageStatus: "rejected", isUsingOverage: false },
    uuid: "00000000-0000-4000-8000-000000000002",
    session_id,
  });
  emit({
    type: "assistant",
    error: "rate_limit",
    parent_tool_use_id: null,
    message: { id: "msg_quota", role: "assistant", content: [{ type: "text", text: reason }] },
    uuid: "00000000-0000-4000-8000-000000000003",
    session_id,
  });
  emit({ type: "result", subtype: "success", is_error: true, result: reason, session_id });
}
