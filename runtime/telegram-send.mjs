// 텔레그램 연결은 20번에 한 번쯤 1초 만에 끊긴다(2026-12-29 측정 2/40). 답이 안 가는 것보다 두 번 가는 게 나아서 두 번까지 다시 보낸다.
const DROPPED=/ECONNRESET|socket connection was closed|Unable to connect|ConnectionRefused|fetch failed/i;
export async function sendRetrying(once,wait=1000){
 let r=await once();
 for(let i=0;i<2&&r.code!==0&&DROPPED.test(r.err??'');i++){await new Promise(f=>setTimeout(f,wait));r=await once();}
 if(r.code!==0)throw new Error('telegram_send_unconfirmed: 회장님께 안 갔을 수 있다. 대화를 확인하고 없으면 --again으로 다시 보낸다. '+String(r.err??'').replace(/\d{6,}:[\w-]{20,}/g,'[token]').trim().slice(-300));
 return r;
}
