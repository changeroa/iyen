// Takes secrets and internal addresses out of what leaves the machine. It knows shapes, not meanings: a secret that
// looks like a word gets through.
import {createHash} from 'node:crypto';
import {isIPv4} from 'node:net';

export const MASK='[가림]';
export const TITLE_MAX=200,ID_MAX=200;
export const sha256=text=>createHash('sha256').update(text).digest('hex');

const START='(?<![A-Za-z0-9])';
const TOKENS=new RegExp(START+'(?:'+[
 'sk-[\\w-]{4,}','gh[pousr]_\\w{4,}','github_pat_\\w{4,}','xox[a-z]-[\\w-]{4,}','lin_api_\\w{4,}','AKIA[0-9A-Z]{4,}','dui_\\w{4,}',
 'eyJ[\\w-]{4,}\\.[\\w-]{4,}(?:\\.[\\w-]*)?',
].join('|')+')','g');
// Titles here are mostly Korean, so the Korean names count too.
const NAMES='password|token|secret|key|비밀\\s?번호|비번|암호|패스워드|토큰|열쇠';
// A title is cut at 200 in the DB, so a quote may never close.
const NAMED=new RegExp(`(${NAMES})(s?[은는]?[\\\\"']*\\s*[=:：]\\s*)(?:(?:Bearer|Basic)\\s+)?(?:\\\\?"[^"]*(?:"|$)|'[^']*(?:'|$)|\\S+)`,'gi');
// "비번은 x" has no sign. Only a value written in Latin letters, digits or signs is taken, so "비번은 바꿨음" stays.
const SPOKEN=new RegExp(`(${NAMES})([은는]\\s+)[!-~]{4,}`,'gi');
const LOGIN_URL=/[a-z][a-z0-9+.-]*:\/\/[^\s/@:]*:[^\s]*@[^\s]*/gi;
const HEX=/[0-9a-f]{32,}/gi;
const BASE64=/[A-Za-z0-9+/_-]{32,}={0,2}/g;
// Paths, slugs and UUIDs are long too. Random base64 of this length always has a capital; those do not.
const slug=run=>/[/_-]/.test(run)&&!/[A-Z+]/.test(run);
const IPV4=/(?<!\d)(?<!\d\.)\d{1,3}(?:\.\d{1,3}){3}(?!\d|\.\d)/g;
const IPV6=/(?<![0-9a-z])(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):(?:[0-9a-f]{0,4}:){1,6}[0-9a-f]{0,4}(?:%\w+)?|(?<![0-9a-f])(?:::|(?:0{1,4}:){7})0{0,3}1(?![0-9a-f:])/gi;
const HOSTS=/(?<![\w-])(?:localhost|(?:[\w-]+\.)+(?:local|internal|lan|ts\.net|home\.arpa))(?![\w-]|\.\w)/gi;

function internal(ip){
 if(!isIPv4(ip))return false;
 const [a,b]=ip.split('.').map(Number);
 return a===10||a===127||(a===172&&b>=16&&b<32)||(a===192&&b===168)||(a===100&&b>=64&&b<128)||(a===169&&b===254);
}

/** names: internal host names from the config file. -> {text(value), title(value), id(value), clean(value)} */
export function masker(names=[]){
 const own=names.length&&new RegExp('(?<![\\w-])(?:[\\w-]+\\.)*(?:'+[...names].sort((a,b)=>b.length-a.length).map(n=>n.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')+')(?![\\w-])','gi');
 const text=value=>{
  let out=value.replace(LOGIN_URL,MASK).replace(NAMED,(_,name,sep)=>name+sep+MASK).replace(SPOKEN,(_,name,sep)=>name+sep+MASK).replace(TOKENS,MASK).replace(HEX,MASK)
   .replace(BASE64,run=>slug(run)?run:MASK).replace(IPV4,ip=>internal(ip)?MASK:ip).replace(IPV6,MASK).replace(HOSTS,MASK);
  if(own)out=out.replace(own,MASK);
  return out;
 };
 const clean=value=>text(value)===value;
 return {
  text,clean,
  // Masked before it is cut: half a token has no shape.
  title:value=>value===null?null:[...text(value)].slice(0,TITLE_MAX).join(''),
  // Every column that names a row goes through here, so a replaced key still matches where others point at it.
  id:value=>value===null?null:value&&value.length<=ID_MAX&&clean(value.replace(/^(pr:[\w.-]+)\//,'$1 '))?value:sha256(value),
 };
}
