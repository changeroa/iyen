// The duty session hands one thing up to the lead:  node runtime/duty-raise.mjs question|blocker "TEXT with links"
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {enqueue,root} from './inbox.mjs';

const [kind,text]=process.argv.slice(2);
if(!['question','blocker'].includes(kind)||!text?.trim())throw new Error('usage: duty-raise.mjs question|blocker TEXT');
const id='duty-'+randomUUID();
// The duty session's own DORI_INBOX_DIR points at its inbox, so the lead's is named here.
enqueue({id,source:'lane',kind,key:'duty',text:'[당직] '+text},process.env.DORI_LEAD_INBOX||join(root,'state/unified-inbox'));
console.log('raised lane-'+id);
