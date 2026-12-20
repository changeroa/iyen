export async function setup(g){
 g.SENV={...process.env, DORI_SLACK_CONFIG:'/Users/iyen/.dori/slack-runtime.json'};
 g.run=async(...a)=>{const p=await Bun.$`/Users/iyen/.dori/bin/slack ${a}`.env(g.SENV).nothrow(); return p.stdout.toString()+p.stderr.toString();};
 const cfg=JSON.parse(await Bun.file('/Users/iyen/.dori/slack-runtime.json').text()); g.tok=(await Bun.file(cfg.tokenFiles.CHANNELS_SLACK_USER_TOKEN_464A71ABD30087B4).text()).trim();
 g.eyes=async(ch,ts)=>(await fetch('https://slack.com/api/reactions.add',{method:'POST',headers:{Authorization:`Bearer ${g.tok}`,'Content-Type':'application/json'},body:JSON.stringify({channel:ch,timestamp:ts,name:'eyes'})}).then(r=>r.json())).ok;
 g.inbox=async(...a)=>{const p=await Bun.$`/Users/iyen/.dori/bin/inbox ${a}`.nothrow(); return p.stdout.toString()+p.stderr.toString();};
 // Unified events (any source) are accepted through bin/inbox; eyes only on iyen-workspace Slack messages.
 g.take=async(id)=>{const u=`/Users/iyen/.dori/state/unified-inbox/${id}.json`,unified=await Bun.file(u).exists(); const a=unified?await g.inbox('accept','--event',id):await g.run('accept','--event',id); const j=JSON.parse(await Bun.file(unified?u:`/Users/iyen/.dori/state/inbox/${id}.json`).text()); let e=null; if(j.owner&&j.channel&&(j.source??'slack')==='slack') e=await g.eyes(j.channel,j.ts); return {a:a.trim().split('\n')[0], j, e};};
}