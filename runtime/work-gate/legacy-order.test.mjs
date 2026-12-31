// Legacy timestamps are not an application sequence. Only isolated test databases are used.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {database, PG} from '../work/fixtures.mjs';
const sql = name => readFileSync(new URL(`../../work-db/server/sql/${name}`, import.meta.url), 'utf8');
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const ids = [A, B].map(sha => `eff:deploy:app:${sha}:2`);
const upgrade = () => sql('upgrade/005-gate-refute2.sql');
const skip = PG ? false : 'WORK_DB_PG is not set';
function legacy(db) {
  db.sql('CREATE DATABASE legacy', 'postgres');
  const q = text => db.sql(text, 'legacy');
  q(readFileSync(new URL('./fixtures/schema-7ba397c.sql', import.meta.url), 'utf8'));
  q(readFileSync(new URL('../../work-db/test/seed.sql', import.meta.url), 'utf8'));
  q("INSERT INTO work.repo_policy VALUES ('o/r','{review}'); INSERT INTO work.deploy_target VALUES ('deploy:app','o/r')");
  return q;
}
function upgrades(q) {
  for (const name of ['001-wait-rules', '002-unknown-deploy', '003-gate-refute', '004-gate-sync']) q(sql(`upgrade/${name}.sql`));
}
const snapshot = q => q(`SELECT jsonb_build_object(
  'event',(SELECT jsonb_agg(e ORDER BY event_id) FROM work.event e),
  'result',(SELECT jsonb_agg(r ORDER BY event_id) FROM work.event_result r),
  'effect',(SELECT jsonb_agg(f ORDER BY effect_id) FROM work.effect f))::text`);
function mustRefuse(q) {
  const before = snapshot(q);
  assert.throws(() => q(upgrade()), error => {
    assert.match(error.message, /005 ambiguous legacy deployment order/);
    for (const id of ids) assert.ok(error.message.includes(id), `diagnostic includes ${id}`);
    assert.match(error.message, /event=/);
    return true;
  });
  assert.equal(snapshot(q), before, 'failure rolls back targets and numbers, preserving original events/results');
  assert.equal(q('SELECT count(*) FROM work.effect WHERE settled_no IS NOT NULL'), '0', 'no guessed latest commit can be exposed to deployed');
  // A second attempt must not silently accept a partially completed migration.
  assert.throws(() => q(upgrade()), /005 ambiguous legacy deployment order/);
}

test('005 refuses actual old-schema same-sync parked A then normal B instead of permitting B redeploy', {skip}, () => {
  const db = database();
  try {
    const q = legacy(db);
    const events = [
      ['effect.settled', ids[0], {result:'confirmed',ref:'A-live'}],
      ['effect.intended', ids[0], {kind:'deploy',target:'app'}],
      ['effect.intended', ids[1], {kind:'deploy',target:'app'}],
      ['effect.settled', ids[1], {result:'confirmed',ref:'B-live'}],
    ].map(([kind,subject,body], i) => ({seq:i+1,key:`park:${i}`,kind,subject,body,actor:'iyen',at:`2026-01-01T00:00:0${i}Z`}));
    assert.match(q(`SELECT work.sync('node-a',$J$${JSON.stringify(events)}$J$)`), /parked/);
    assert.equal(q("SELECT count(*) FROM work.event_result WHERE result='applied'"), '4', 'A was retried by the real old schema');
    assert.equal(q('SELECT a.at > b.at FROM work.event_result a, work.event_result b WHERE a.event_id=1 AND b.event_id=4'), 't', 'old timestamp falsely places A after B');
    assert.equal(q("SELECT ref FROM work.effect WHERE effect_id='"+ids[1]+"'"), 'B-live');
    upgrades(q);
    mustRefuse(q);
  } finally { db.stop(); }
});

test('005 refuses mixed legacy and numbered confirmations without modifying modern sequence', {skip}, () => {
  const db = database();
  try {
    const q = legacy(db);
    let seq = 0;
    const confirm = id => {
      for (const [kind,body] of [['effect.intended',{kind:'deploy',target:'app'}], ['effect.settled',{result:'confirmed',ref:'live'}]]) {
        const event = {seq:++seq,key:`mixed:${seq}`,kind,subject:id,body,actor:'iyen',at:'2026-01-01T00:00:00Z'};
        q(`SELECT work.sync('node-a',$J$${JSON.stringify([event])}$J$)`);
      }
    };
    confirm(ids[0]);
    upgrades(q);
    confirm(ids[1]);
    const modern = q(`SELECT settled_no FROM work.effect WHERE effect_id='${ids[1]}'`);
    assert.match(modern, /^[0-9]+$/);
    const before = snapshot(q);
    assert.throws(() => q(upgrade()), /005 ambiguous legacy deployment order/);
    assert.equal(snapshot(q), before);
    assert.equal(q(`SELECT settled_no FROM work.effect WHERE effect_id='${ids[1]}'`), modern);
  } finally { db.stop(); }
});

test('005 refuses even sequential same-node legacy confirmations: timestamp or event ID is not proof', {skip}, () => {
  const db = database();
  try {
    const q = legacy(db);
    let seq = 0;
    for (const id of ids) for (const [kind,body] of [['effect.intended',{kind:'deploy',target:'app'}], ['effect.settled',{result:'confirmed',ref:'live'}]]) {
      const event = {seq:++seq,key:`sequential:${seq}`,kind,subject:id,body,actor:'iyen',at:'2026-01-01T00:00:00Z'};
      q(`SELECT work.sync('node-a',$J$${JSON.stringify([event])}$J$)`);
    }
    upgrades(q);
    mustRefuse(q);
  } finally { db.stop(); }
});
