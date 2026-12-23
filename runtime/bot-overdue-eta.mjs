// 자기 착수·지연 글만 약속으로 본다. 남의 예상 시간을 인용한 글은 세지 않는다.
// 지연 알림(`지연: <이유> / 예상 N분`)은 완료가 아니라 그 글 시각부터 기한을 다시 잡는 약속이다(팀 규칙 "착수 알림과 예상 시간").
const NOTICE = /^\s*(?:<@\w+>\s*)?(?:착수|지연\s*:)[^\n]*예상\s*(\d+)\s*분/;

// 봇별 마지막 약속. 약속 뒤에 같은 봇의 다른 글이 올라오면 답한 것으로 본다(done).
export function latestEtas(messages, since = 0) {
 const etas = {};
 for (const m of messages ?? []) {
  if (!m.user || +m.ts < since) continue;
  const notice = (m.text || '').match(NOTICE);
  if (notice) etas[m.user] = {ts: +m.ts, min: +notice[1], done: false};
  else if (etas[m.user]) etas[m.user].done = true;
 }
 return etas;
}

export const isPastDue = (eta, now, graceSec = 0) => !eta.done && now > eta.ts + eta.min * 60 + graceSec;
