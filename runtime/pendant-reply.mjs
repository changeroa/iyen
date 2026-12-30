// 펜던트 부름의 답 가운데 소리로 읽을 글을 보낸다(IYEN-366). 사용: node pendant-reply.mjs <부름 id> "읽을 글"
// 한 번만 보낸다. 못 보내도 텔레그램 답은 이미 나갔으므로 다시 보내지 않는다.
import {calls} from './pendant-calls.mjs';

// What the receiver's status codes mean; see its README.
const WHY = {400: '80자를 넘었거나 읽을 것이 없음', 404: '없는 부름', 409: '이 부름에는 이미 글을 보냄', 410: '부름에서 5분이 지남', 503: '서버에 목소리 설정이 없음'};

export async function sendReply({http, id, text}) {
  const res = await http('/v1/calls/reply', {method: 'POST', body: JSON.stringify({id, text})});
  if (!res.ok) throw new Error(WHY[res.status] ?? `calls ${res.status}`);
}

if (import.meta.main) {
  const [id, text, ...more] = process.argv.slice(2);
  try {
    if (!id || !text?.trim() || more.length) throw new Error('사용: pendant-reply.mjs <부름 id> "읽을 글"');
    await sendReply({http: calls(), id, text});
    console.log('SENT ' + id);
  } catch (error) {
    console.log('NOT_SENT ' + String(error.message).slice(0, 160));
    process.exitCode = 1;
  }
}
