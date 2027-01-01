// The table of `work sessions`: work.sessions() in the order the database gives, with what to look at next in plain words.
const SEOUL = new Intl.DateTimeFormat('en-US', {timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'});
// Put together here: without a year, a locale may write the day before the month.
const at = value => {
  if (!value) return undefined;
  const p = Object.fromEntries(SEOUL.formatToParts(new Date(value)).map(({type, value}) => [type, value]));
  return `${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
};
/** Machines that are not asked. Their line is always shown, so that "no window" and "not looked" never look alike. */
export const UNWATCHED = ['jos-macbook-air'];

const STATE = {working: '도는 중', stopped: '멈춤', gone: '창 없음', unknown: '모름'};
const WHY = {hc_unavailable: 'hc에 닿지 않음', timeout: '시간 초과', bad_response: '잘못된 응답', no_report: '상태 보고 없음'};
const WAIT = {decision: '결정', ob: '다른 업무', quiet: '예정된 대기', ci: 'CI'};
const open = row => Boolean(row.ob_id) || row.run_live;

function state(row) {
  if (!row.watched) return '안 봄';
  if (row.window_link === 'ambiguous') return '어떤 창인지 확인해 주세요';
  if (!row.window_state) return row.run_id || row.ob_id ? '창을 쓰지 않음' : '';
  if (row.window_state !== 'unknown') return `${STATE[row.window_state]} · ${at(row.observed_at)}`;
  const why = WHY[row.reason] ?? (row.observed_at ? '관측이 오래됨' : '창 연결을 못 찾음');
  const last = row.prev_state ? `이전 관측 ${STATE[row.prev_state]} ${at(row.observed_at)}` : row.observed_at ? `마지막 관측 ${at(row.observed_at)}` : '관측 없음';
  return `모름 (${why}) · ${last}`;
}
function next(row) {
  if (row.priority === 1) return '기한이 지났어요';
  if (row.priority === 2) return '창이 닫혔는데 일이 안 끝났어요';
  if (row.priority === 3) return '멈춰 있는데 기다리는 것이 없어요';
  if (!row.ob_id && !row.run_id) return '업무 없음';
  return open(row) && row.window_link === 'ambiguous' ? '창을 확인해 주세요' : '';
}
function line(row) {
  return [
    next(row) || '-',
    row.address ? `${row.node_id}/${row.address}${row.shared > 1 ? ` (함께 ${row.shared}건)` : ''}` : '-',
    state(row) || '-',
    row.title ?? (row.run_id ? row.run_id : '업무 없음'),
    row.holder ?? '-',
    row.ob_state ?? '-',
    at(row.due_at) ?? '미등록',
    row.waits?.length ? row.waits.map(w => WAIT[w]).join(', ') : '-',
  ].join(' | ');
}

/** Open replies are counted per holder and, unless `all`, those without a live run are folded into that count; so are closed windows that belong to nothing, which are left out. */
export function shape({judged_at, rows}, all = false) {
  const now = Date.parse(judged_at), folded = new Map(), counted = new Set(), shown = [];
  for (const row of rows) {
    if (!all && !row.ob_id && !row.run_id && row.window_state === 'gone') continue;
    if (!all && row.kind === 'reply') {
      const sum = folded.get(row.holder) ?? {holder: row.holder, open: 0, overdue: 0, earliest_due: null};
      folded.set(row.holder, sum);
      // One reply with two live runs is two rows and one reply.
      if (!counted.has(row.ob_id)) {
        counted.add(row.ob_id);
        sum.open++;
        if (Date.parse(row.due_at) < now) sum.overdue++;
        if (row.due_at && (!sum.earliest_due || Date.parse(row.due_at) < Date.parse(sum.earliest_due))) sum.earliest_due = row.due_at;
      }
      if (!row.run_live) continue;
    }
    shown.push(row);
  }
  return {judged_at, rows: shown, replies: [...folded.values()], unwatched: UNWATCHED};
}

export function table(view, all = false) {
  const lines = [`판정 ${at(view.judged_at)} (서울)`, '다음 확인 | 창 | 창 상태 · 관측 | 업무 | 담당 | 업무 상태 | 기한 | 기다림'];
  for (const row of view.rows) lines.push(line(row) + (all && row.source_ref ? ` | ${row.source_ref}` : ''));
  if (!view.rows.length) lines.push('(보일 행이 없어요)');
  for (const r of view.replies) lines.push(`열린 답글 ${r.holder}: ${r.open}건 · 기한 지남 ${r.overdue}건 · 가장 이른 기한 ${at(r.earliest_due) ?? '미등록'} (낱낱이: work sessions --all)`);
  for (const node of view.unwatched) lines.push(`${node} · 안 봄`);
  return lines.join('\n');
}
