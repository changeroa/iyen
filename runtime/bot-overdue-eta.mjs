// 자기 착수·지연 글만 약속으로 본다. 남의 예상 시간을 인용한 글은 세지 않는다.
// 지연 알림(`지연: <이유> / 예상 N분`)은 완료가 아니라 그 글 시각부터 기한을 다시 잡는 약속이다(팀 규칙 "착수 알림과 예상 시간").
const NOTICE = /^\s*(?:<@\w+>\s*)?(착수|지연\s*:)[^\n]*예상\s*(\d+)\s*분/;

const withoutAck = text => text.replace(/[^.\n]*(접수|늦게|받았|봤어|알겠|죄송|미안)[^.\n]*/g, '');
const PAST = /[었았였됐했]어요|[었았였됐했]습니다|완료|merged/i;
// 과거형 보고가 있는지 본다. 접수·사과 문장은 빼고 센다(IYEN-64).
export const reportsPast = text => PAST.test(withoutAck(text));

// 올렸·고쳤·마쳤처럼 받침이 ㅆ인 과거형을 모두 센다(현재형 '있', 예정형 '겠' 제외).
const SS_FINAL = Array.from({length: 399}, (_, i) => String.fromCharCode(0xAC00 + i * 28 + 20)).filter(c => c !== '있' && c !== '겠').join('');
const FINISHED = new RegExp(`[${SS_FINAL}](?:습니다|어요)|완료|merged`, 'i');
const URL_TOKEN = /<?https?:\/\/[^\s>]+>?/g;
// 상태 줄이 In Progress이고 뒤에 산출물 링크(` · <링크>`)가 없으면 작업을 시작했다는 공지다.
const STARTED_LINE = /^IYEN-\d+ In Progress <[^>\n]+>[\t ]*$/m;
const ONGOING = /(?:중|중입니다|중이에요|중이고|중이며)[.!]?$/;
// 결과가 아닌 문장: 진행 중, 예정, 아직 안 됨, 다시 돌리거나 시작했다는 보고, 확인했다는 답.
const NOT_RESULT = /(?:겠습니다|게요|예정입니다|(?:않았|못했|남았)(?:습니다|어요)|(?:재실행|다시 실행|재시도|시작|착수)(?:을|를)?\s*했(?:습니다|어요)|^(?:네,?\s*)?확인했(?:습니다|어요))[.!]?$/;

// 결과 글: 파일, 산출물 링크, 끝난 일을 알리는 문장 중 하나가 있다. 진행 상황만 전하는 글은 결과가 아니다.
export function isResult({text = '', files = []}) {
 if (files.length) return true;
 if (STARTED_LINE.test(text)) return false;
 const sentences = text.split(/(?<=[.!?])\s+|\n+/).map(raw => ({raw, plain: raw.replace(URL_TOKEN, '').trim()})).filter(s => s.raw.trim());
 if (!sentences.length || ONGOING.test(sentences[0].plain)) return false; // 첫 문장이 진행 중이면 글 전체가 진행 보고다.
 return sentences.some(({raw, plain}) => !ONGOING.test(plain) && !NOT_RESULT.test(plain)
  && (FINISHED.test(withoutAck(plain)) || (raw.match(URL_TOKEN) ?? []).some(url => !url.includes('/actions/runs/'))));
}

// 봇별 마지막 약속. 약속 뒤에 같은 봇의 결과 글이 올라오면 답한 것으로 본다(done).
export function latestEtas(messages, since = 0) {
 const etas = {};
 for (const m of messages ?? []) {
  if (!m.user || +m.ts < since) continue;
  const notice = (m.text || '').match(NOTICE);
  if (notice) etas[m.user] = {ts: +m.ts, min: +notice[2], delayed: notice[1] !== '착수', done: false};
  else if (etas[m.user] && isResult(m)) etas[m.user].done = true;
 }
 return etas;
}

export const isPastDue = (eta, now, graceSec = 0) => !eta.done && now > eta.ts + eta.min * 60 + graceSec;

// 중복 억제는 약속 글마다 따로 해서, 지연 알림의 새 기한이 지나면 다시 알린다.
// 이전 버전은 턴 시작 시각을 키로 썼고 지연 글에는 알리지 않았다. 그 기록이 있으면 착수 기한은 이미 알린 것이다.
export function reportOverdue({role, run, eta, now, seen, say}) {
 if (!isPastDue(eta, now)) return;
 const turnKey = `O${role}${run.startedAt}`;
 const key = !eta.delayed && seen[turnKey] ? turnKey : `O${role}${eta.ts}`;
 say(key, `OVERDUE ${role} ${run.channel}/${run.thread} 예상 ${eta.min}분, 실제 ${Math.floor((now - run.startedAt / 1000) / 60)}분째`);
}
