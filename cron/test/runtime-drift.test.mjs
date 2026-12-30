import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {drift,report} from '../lib/runtime-drift.mjs';

const tree=files=>{const dir=mkdtempSync(join(tmpdir(),'drift-'));for(const [name,text] of Object.entries(files)){mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),text);}return dir;};

test('names what differs or is only on the machine, and changes nothing',()=>{
 const live=tree({'a.mjs':'1','pi-lead/b.ts':'new','c.mjs':'only here','LEAD.md':'private','f.sh':'x','g.json':'x','run':'x','node_modules/d.mjs':'x','._a.mjs':'x','e.bak':'x','sync.log':'x','policy-sync/last-sha':'x','e.mjs.bak-0101':'x','e.mjs.orig':'x','e.mjs.before-fix':'x'});
 const repo=tree({'a.mjs':'1','pi-lead/b.ts':'old','LEAD.md':'public','only-repo.mjs':'x'});
 assert.deepEqual(drift(live,repo),['c.mjs','f.sh','g.json','pi-lead/b.ts','run']);
 assert.equal(readFileSync(join(repo,'pi-lead/b.ts'),'utf8'),'old');
 assert.match(report(drift(live,repo)),/5개\)\n• c\.mjs\n/);
});
test('launchd starts the check once a day',()=>{
 const text=readFileSync(new URL('../../runtime/launchd/com.iyen.dori.cron.runtime-drift-daily.plist',import.meta.url),'utf8');
 assert.match(text,/run-job<\/string>\s*<string>runtime-drift-daily</);
 assert.match(text,/<key>StartCalendarInterval<\/key><dict><key>Hour<\/key><integer>9<\/integer><key>Minute<\/key><integer>30</);
});
test('says nothing when everything is the same',()=>{
 assert.equal(report(drift(tree({'a.mjs':'1'}),tree({'a.mjs':'1','b.mjs':'2'}))),'NO_REPLY');
});
