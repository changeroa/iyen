// The board's ingest contract (changeroa/agent-dashboard). The server checks the same rules; change both together.
import {z} from "zod";

const text = z.string().trim().min(1).max(500);
const short = z.string().trim().min(1).max(120);
const timestamp = z.string().datetime({offset:true});
const https = z.string().max(2048).refine(value=>{
  try {const url=new URL(value);return url.protocol==="https:"&&!url.username&&!url.password;} catch{return false;}
});
const image = z.strictObject({src:z.string().max(150_000).regex(/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/), caption:short});

const evidence = z.discriminatedUnion("kind",[
  z.strictObject({kind:z.literal("quote"), source:short, text}),
  z.strictObject({kind:z.literal("compare"), label:short, before:z.strictObject({label:short, value:z.number().nonnegative()}),
    after:z.strictObject({label:short, value:z.number().nonnegative()}), unit:short.nullish(), meaning:text}),
  z.strictObject({kind:z.literal("risk"), text}),
  z.strictObject({kind:z.literal("images"), images:z.array(image).min(1).max(4)}),
  z.strictObject({kind:z.literal("checklist"), label:short, items:z.array(z.strictObject({label:short, ok:z.boolean(), note:short.nullish()})).min(1).max(10)}),
  z.strictObject({kind:z.literal("copy"), label:short, text}),
]);

const option = z.strictObject({key:z.string().trim().min(1).max(4), label:short, pros:z.array(short).max(4), cons:z.array(short).max(4), image:image.nullish()});

const DONE = "done";
const decisionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:-]{0,63}$/);
const decision = z.strictObject({
  id:decisionId.nullish(), question:text, status:z.enum(["open","decided"]), rec:z.string().trim().min(1).max(4).nullish(),
  chosen:z.string().trim().min(1).max(4).nullish(), answer:text.nullish(), options:z.array(option).max(4),
  link:z.strictObject({label:short, url:https}).nullish(), confirm:short.nullish(), evidence:z.array(evidence).max(6),
}).refine(d=>(d.options.length ? d.options.some(o=>o.key===d.rec) : !d.rec&&!!d.link)
  &&(!d.chosen||d.options.some(o=>o.key===d.chosen)||(d.chosen===DONE&&!!d.confirm))&&(d.status==="open")===!d.chosen);

const explain = z.strictObject({
  what:text,
  why:z.strictObject({who:short, when:timestamp.nullish(), quote:text.nullish()}).nullish(),
  steps:z.array(z.strictObject({label:short, state:z.enum(["done","now","todo"]), at:timestamp.nullish()})).max(8),
  blocker:text.nullish(),
  decisions:z.array(decision).max(6),
});

const item = z.strictObject({kind:z.enum(["request","lane","ticket"]), title:text, owner:text.nullish(), at:timestamp.nullish(), url:https.nullish(),
  id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_:.-]{0,79}$/).nullish(), state:z.enum(["progress","waiting","review","blocked","stalled","done"]).nullish(),
  private:z.boolean().nullish(), explain});

export const nowSnapshot = z.strictObject({observedAt:timestamp, items:z.array(item).max(100)});
