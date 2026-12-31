// The range it hands over becomes the state only when the run succeeds, so a failed run is tried again with the same range.
// The code is not beside the job once the state folder has moved, so it is found through IYEN_CODE (run-job).
const {batchEnd, conversation} = await import(`${process.env.IYEN_CODE}/runtime/pi-lead/conversation.ts`);
const {fire, prev, skip} = await import(`${process.env.IYEN_CODE}/cron/lib/gate.mjs`);

const QUIET_MS = 10 * 60_000, DAY_MS = 86_400_000;
const after = prev.until ?? new Date(Date.now() - DAY_MS).toISOString();
const {lines} = await conversation({after});
if (!lines.some(({speaker}) => speaker !== 'lead')) skip();
if (Date.now() - Date.parse(lines.at(-1).ts) < QUIET_MS) skip();
const until = batchEnd(lines);
fire(`새 대화 ${lines.filter(({ts}) => ts <= until).length}개: ${after} 뒤부터 ${until}까지`, {after, until});
