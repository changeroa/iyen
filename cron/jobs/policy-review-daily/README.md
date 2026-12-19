# Policy review job

The scheduler cadence and destination are unchanged. The `agent-team-channel` and `po` roles must be defined in the private identity map. The job requires a Linear read key with access to issue history and the Slack runtime's `userSecret` with posting, history and message metadata access in the target channel. Validate these in a test channel before enabling the new runner on the Mac.

The gate uses issue history IDs, and lane IDs derived from the append-only history, to process terminal transitions once. The inclusive five-minute lookback is the indexing-lag budget. Any read failure leaves the committed checkpoint unchanged. Keep the existing `policy-review-daily.gate.json` during upgrade; legacy seen keys and posted timestamps remain readable.

`run-job` handles policy reports as a single top-level Slack message. Its local outbox (`state/policy-review-daily.slack-outbox.json`) records the attempt before posting and stores a confirmed `ts` before committing the gate and success status. A recovered message must carry the exact outbox ID in Slack message metadata. A missing result, missing permission or history lookup failure is not evidence that no message was sent. The next run continues checking the outbox without generating a new report or sending again. An explicit Slack rejection that establishes non-delivery permits retry of the saved report.

Pause the job during upgrade or rollback. Do not delete an unresolved outbox or roll back to a runner that ignores it before reconciling the attempt. If history access is broken, restore access first; if no message can be confirmed, leave the attempt blocked for manual reconciliation. An empty runner lock after an interrupted startup also requires operator inspection before removal.
