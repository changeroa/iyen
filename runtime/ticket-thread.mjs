export function holdDeadline(description){
 const key='stall-hold-until:';
 const fields=(description??'').split(/\r?\n/).map(line=>line.trim()).filter(line=>line.startsWith(key));
 if(fields.length!==1)return null;
 const value=fields[0].slice(key.length).trim();
 const match=/^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
 if(!match)return null;
 // Date.parse can roll impossible calendar dates into the following month.
 const calendarDay=new Date(`${match[1]}T00:00:00Z`);
 if(!Number.isFinite(calendarDay.getTime())||calendarDay.toISOString().slice(0,10)!==match[1])return null;
 const deadline=Date.parse(value);
 return Number.isFinite(deadline)?deadline:null;
}

export function threadOf(issue){
 const urls=[...(issue.attachments?.nodes??[]).map(a=>a.url),issue.description??''];
 for(const u of urls){const m=/slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(u??'');if(m)return {channel:m[1],ts:m[2]+'.'+m[3],url:`https://iyen.slack.com/archives/${m[1]}/p${m[2]}${m[3]}`};}
 return null;
}

// Every Slack thread attached to the ticket (a description link is only evidence). A link to a reply names its root in thread_ts.
export function threadsOf(issue){
 const threads=new Map();
 for(const {url} of issue.attachments?.nodes??[]){
  const m=/slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/.exec(url??'');if(!m)continue;
  const root=/[?&]thread_ts=(\d{10})\.(\d{6})/.exec(url)??[null,m[2],m[3]];
  threads.set(m[1]+'/'+root[1]+'.'+root[2],{channel:m[1],ts:root[1]+'.'+root[2],url:`https://iyen.slack.com/archives/${m[1]}/p${root[1]}${root[2]}`});
 }
 return [...threads.values()];
}
