// The board's ingest contract (changeroa/agent-dashboard). The server checks the same rules; change both together.
import {z} from "zod";

const decisionStatuses = ["decision", "action", "done", "replaced"];
const text = z.string().trim().min(1).max(2000);
const timestamp = z.string().datetime({offset:true});
const link = z.discriminatedUnion("state", [
  z.strictObject({state:z.literal("open"), url:z.string().max(2048).refine(value=>{
    try {const url=new URL(value);return url.protocol==="https:"&&!url.username&&!url.password;} catch{return false;}
  })}),
  z.strictObject({state:z.enum(["unregistered", "restricted", "failed"])}),
]);

const decision = z.strictObject({
  value:z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  title:text.nullish(), question:text.nullish(), rec:text.nullish(), reason:text.nullish(),
  options:z.array(text).min(1).max(20).nullish(), deadline:text.nullish(), impact:text.nullish(),
  registeredOn:z.string().date().nullish(),
  statusCategory:z.enum(decisionStatuses).optional(),
  statusEvidence:z.strictObject({basis:z.enum(["explicit", "inferred"]), checkedAt:timestamp}).optional(),
  url:link.optional(),
  related:z.array(z.strictObject({label:text, status:text.nullable(), checkedAt:timestamp, link:link.optional()})).max(20).nullish(),
}).refine(item=>!item.statusEvidence || !!item.statusCategory);

const view = z.array(decision).max(500).refine(items=>new Set(items.map(item=>item.value)).size===items.length);
const ownerView = view.superRefine((items,ctx)=>{
  items.forEach((item,index)=>{
    if(item.statusCategory!==undefined && item.statusEvidence===undefined) {
      ctx.addIssue({code:"custom",path:[index,"statusEvidence"],message:"Owner status requires evidence"});
    }
  });
});
export const decisionSnapshot = z.discriminatedUnion("state", [
  z.strictObject({state:z.literal("ready"), observedAt:timestamp, owner:ownerView, qa:view}),
  z.strictObject({state:z.literal("failed"), observedAt:timestamp}),
]);
