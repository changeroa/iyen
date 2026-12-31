import {iyenHome} from '../runtime/home.mjs';
import * as S from '../runtime/slack-common.mjs';
const cfg=await S.config();const tok=await S.secret(cfg,cfg.userSecret);
const chans={"@skillar-channel":"skillar","@healine-channel":"healine","@dui-channel":"dui"};
const now=Date.now()/1000;let skip=[];try{skip=(await Bun.file(iyenHome()+'/state/chan-stall-skip.txt').text()).split('\n').map(x=>x.trim()).filter(Boolean)}catch{}
for(const [ch,name] of Object.entries(chans)){if(skip.includes(name))continue;
  const h=await S.api(tok,"conversations.history",{channel:ch,limit:15});
  let latest=0;for(const m of h.messages||[]){latest=Math.max(latest,+m.ts,+(m.latest_reply||0));}
  const idle=now-latest;
  if(idle>7200&&idle<86400)console.log("CHANSTALL #"+name+" idle="+Math.floor(idle/60)+"m");
}
