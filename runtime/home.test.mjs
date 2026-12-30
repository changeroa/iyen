import assert from 'node:assert/strict';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {iyenHome} from './home.mjs';

test('~/.iyen is used only once the move has written its marker', async t=>{
  const home=await mkdtemp(join(tmpdir(),'iyen-home-'));
  t.after(()=>rm(home,{recursive:true,force:true}));
  assert.equal(iyenHome({},home),join(home,'.dori'));
  await mkdir(join(home,'.iyen'));
  await writeFile(join(home,'.iyen/config.json'),'{}');
  assert.equal(iyenHome({},home),join(home,'.dori'));
  await writeFile(join(home,'.iyen/.home'),'');
  assert.equal(iyenHome({},home),join(home,'.iyen'));
  assert.equal(iyenHome({IYEN_HOME:'/elsewhere'},home),'/elsewhere');
});
