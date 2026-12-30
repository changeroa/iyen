// 역할 봇이 글 끝에 붙이는 세션 표시 줄(agent-team #120)은 본문이 아니다.
export const withoutSessionLine = text => text.replace(/(?:^|\n)[ \t]*\[role-session [^\]\n]+\]\s*$/, '');

// 자기 착수·지연 글만 약속으로 본다. 남의 예상 시간을 인용한 글은 세지 않는다.
// 지연 알림(`지연: <이유> / 예상 N분`)은 완료가 아니라 그 글 시각부터 기한을 다시 잡는 약속이다(팀 규칙 "착수 알림과 예상 시간").
const NOTICE = /^\s*(?:<@\w+>\s*)*(착수|지연\s*:)[^\n]*예상\s*(\d+)\s*분/;

const withoutAck = text => text.replace(/[^.\n]*(접수|늦게|받았|봤어|알겠|죄송|미안)[^.\n]*/g, '');
const PAST = /[었았였됐했]어요|[었았였됐했]습니다|완료|merged/i;
// 과거형 보고가 있는지 본다. 접수·사과 문장은 빼고 센다(IYEN-64).
export const reportsPast = text => PAST.test(withoutAck(text));

// 착수·지연 글은 예상 시간이 없어도 답이 아니다.
const PROGRESS = /^\s*(?:<@\w+>\s*)*(?:착수|지연)\s*:/;

// 답은 멘션, 링크, 파일, `결정:` 줄 가운데 하나가 있는 글이다. 문장은 읽지 않는다(IYEN-186).
const MARKER = /<@\w+|https?:\/\/|^[ \t]*\*?결정\*?[ \t]*:/m;
const isAnswer = m => {
 const text = withoutSessionLine(m.text || '');
 return !PROGRESS.test(text) && (MARKER.test(text) || m.files?.length > 0);
};

// 봇별 마지막 약속. 약속 뒤에 같은 봇이 답을 올리면 done이다.
export function latestEtas(messages, since = 0) {
 const etas = {};
 for (const m of messages ?? []) {
  if (!m.user || +m.ts < since) continue;
  const notice = (m.text || '').match(NOTICE);
  if (notice) etas[m.user] = {ts: +m.ts, min: +notice[2], delayed: notice[1] !== '착수', done: false};
  else if (etas[m.user] && isAnswer(m)) etas[m.user].done = true;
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

// 이연이가 봇을 다시 부르며 80자 넘게 쓴 답은 결정이나 일을 돌려준 것이라 결과로 본다. 짧은 "확인할게요"는 접수다(2026-12-28 헛알림 5건).
export const handsBack=(message,botIds)=>(message.text||'').length>80&&botIds.some(id=>(message.text||'').includes(`<@${id}>`));
