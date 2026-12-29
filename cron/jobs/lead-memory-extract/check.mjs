// The range it hands over becomes the state only when the run succeeds, so a failed run is tried again with the same range.
import {batchEnd, conversation} from '../../../runtime/pi-lead/conversation.ts';
import {fire, prev, skip} from '../../lib/gate.mjs';

const QUIET_MS = 10 * 60_000, DAY_MS = 86_400_000;
const after = prev.until ?? new Date(Date.now() - DAY_MS).toISOString();
const {lines} = await conversation({after});
if (!lines.some(({speaker}) => speaker !== 'lead')) skip();
if (Date.now() - Date.parse(lines.at(-1).ts) < QUIET_MS) skip();
const until = batchEnd(lines);
fire(`새 대화 ${lines.filter(({ts}) => ts <= until).length}개: ${after} 뒤부터 ${until}까지`, {after, until});
