// What this machine tried to merge or deploy, on its own disk. The database may be away or may not know the outcome yet,
// so an attempt whose result is unknown is kept here and stops the next one until somebody has looked.
//   held: has the place, nothing ran   sent: the command was started   confirmed, failed: known   unknown: must be checked
import {mkdirSync} from 'node:fs';
import {dirname} from 'node:path';

const LONGEST_MS = 4 * 3600_000; // the longest lease the database gives; an older live pid was reused
// Everything here runs as one user, so a pid of somebody else (EPERM) was reused.
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function openJournal(path) {
  const {DatabaseSync} = await import('node:sqlite');
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(path);
  // Two processes making a new journal at once: the change to WAL fails at once, without waiting for busy_timeout.
  const setup = () => db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS attempt (id INTEGER PRIMARY KEY, effect TEXT NOT NULL, resource TEXT NOT NULL, pid INTEGER, at INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('held','sent','confirmed','failed','unknown')), accepted INTEGER NOT NULL DEFAULT 0, ref TEXT,
      intended INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0)`);
  for (let tries = 1; ; tries++) {
    try { setup(); break; } catch (error) {
      if (tries >= 50 || !/locked|busy/i.test(error.message)) throw error;
      await new Promise(done => setTimeout(done, 100));
    }
  }
  const atomic = work => {
    db.exec('BEGIN IMMEDIATE');
    try { const out = work(); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const set = (id, fields) => db.prepare(`UPDATE attempt SET ${Object.keys(fields).map(k => `${k}=?`).join(', ')} WHERE id=?`).run(...Object.values(fields), id);
  // An attempt whose process is gone: nothing happened before the command was started, anything may have after.
  const reap = now => {
    for (const row of all("SELECT * FROM attempt WHERE state IN ('held','sent')")) {
      if (alive(row.pid) && now - row.at < LONGEST_MS) continue;
      set(row.id, row.state === 'held' ? {state: 'failed', ref: '실행 전에 끝남'} : {state: 'unknown'});
    }
  };
  return {
    /** Takes the place on this machine. With `force` (only recording) the row is made even when something is in the way. */
    begin: ({effect, resource, force, now = Date.now()}) => atomic(() => {
      reap(now);
      const deploy = resource.startsWith('deploy:');
      const busy = all("SELECT * FROM attempt WHERE resource=? AND state IN ('held','sent')", resource)[0];
      const unknown = all(`SELECT * FROM attempt WHERE state='unknown' AND ${deploy ? 'resource' : 'effect'}=? ORDER BY id DESC`, deploy ? resource : effect)[0];
      const why = busy ? {code: 'BUSY', text: `이 기기에서 pid ${busy.pid} 이(가) ${busy.resource} 을(를) 쓰는 중`} :
        unknown ? {code: 'RESULT_UNKNOWN', text: `앞선 실행의 결과를 아직 몰라요: ${unknown.effect}`} : null;
      if (why && !force) return {why};
      return {why, id: Number(db.prepare("INSERT INTO attempt (effect, resource, pid, at, state) VALUES (?,?,?,?,'held')").run(effect, resource, process.pid, now).lastInsertRowid)};
    }),
    set,
    /** How this machine's last attempt that the database heard of ended. One refused earlier says nothing about another machine's. */
    before: (effect, id) => all("SELECT state FROM attempt WHERE effect=? AND id<? AND intended=1 AND state NOT IN ('held','sent') ORDER BY id DESC LIMIT 1", effect, id)[0]?.state,
    unknown: (now = Date.now()) => atomic(() => { reap(now); return all("SELECT * FROM attempt WHERE state='unknown' ORDER BY id"); }),
    untold: () => all("SELECT * FROM attempt WHERE intended=1 AND told=0 AND state IN ('confirmed','failed') ORDER BY id"),
    /** Somebody looked and says how it ended. */
    settle: (effect, resource, state, ref, now = Date.now()) => atomic(() => {
      reap(now);
      if (all("SELECT id FROM attempt WHERE effect=? AND state IN ('held','sent')", effect).length) return false;
      const rows = all("SELECT id FROM attempt WHERE effect=? AND state='unknown'", effect);
      for (const row of rows) set(row.id, {state, ref, told: 0});
      if (!rows.length) db.prepare('INSERT INTO attempt (effect, resource, at, state, ref, intended) VALUES (?,?,?,?,?,1)').run(effect, resource, now, state, ref);
      return true;
    }),
    close: () => db.close(),
  };
}
