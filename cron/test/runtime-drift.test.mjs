import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {drift,report} from '../lib/runtime-drift.mjs';

const tree=files=>{const dir=mkdtempSync(join(tmpdir(),'drift-'));for(const [name,text] of Object.entries(files)){mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),text);}return dir;};

test('names what differs or is only on the machine, and changes nothing',()=>{
 const live=tree({'a.mjs':'1','pi-lead/b.ts':'new','c.mjs':'only here','LEAD.md':'private','a.test.mjs':'x','node_modules/d.mjs':'x','e.bak':'x'});
 const repo=tree({'a.mjs':'1','pi-lead/b.ts':'old','LEAD.md':'public','only-repo.mjs':'x'});
 assert.deepEqual(drift(live,repo),['c.mjs','pi-lead/b.ts']);
 assert.equal(readFileSync(join(repo,'pi-lead/b.ts'),'utf8'),'old');
 assert.match(report(drift(live,repo)),/2개\)\n• c\.mjs\n• pi-lead\/b\.ts$/);
});
test('says nothing when everything is the same',()=>{
 assert.equal(report(drift(tree({'a.mjs':'1'}),tree({'a.mjs':'1','b.mjs':'2'}))),'NO_REPLY');
});
