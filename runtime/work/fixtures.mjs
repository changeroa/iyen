// For the tests: a PostgreSQL 18 of their own with the real schema and an account limited as on the server.
// WORK_DB_PG names the programs (work-db/backup/bin/get-pg18.sh makes the folder); without it the database tests are skipped.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

export const PG = process.env.WORK_DB_PG;
const repo = fileURLToPath(new URL('../../', import.meta.url));
export const NODE = 'mac-test', BOTS = 'bot-test';

export function database() {
  const base = mkdtempSync(join(tmpdir(), 'wpg-')), sock = mkdtempSync(join(tmpdir(), 'ws-'));
  const env = {...process.env, PATH: `${PG}/bin:${process.env.PATH}`, LD_LIBRARY_PATH: `${PG}/lib`, WORK_DB_TEST_DIR: base, WORK_DB_TEST_SOCK: sock};
  const pg = action => execFileSync(join(repo, 'work-db/test/tmp-pg.sh'), [action], {env, stdio: ['ignore', 'ignore', 'inherit']});
  const sql = (text, db = 'work') => execFileSync('psql', ['-h', sock, '-U', 'postgres', '-d', db, '-qAtX', '-v', 'ON_ERROR_STOP=1'], {env, input: text, encoding: 'utf8'}).trim();
  pg('init'); pg('start');
  sql('CREATE DATABASE work', 'postgres');
  const schema = readFileSync(join(repo, 'work-db/server/sql/schema.sql'), 'utf8');
  sql(schema);
  sql(`SET search_path = work;
    CREATE ROLE mac LOGIN; CREATE ROLE bots LOGIN; CREATE ROLE lead LOGIN; GRANT work_node TO mac, bots; GRANT work_lead TO lead;
    INSERT INTO node (node_id, db_role) VALUES ('${NODE}', 'mac'), ('${BOTS}', 'bots');
    INSERT INTO actor VALUES ('owner', 'owner', NULL, NULL), ('iyen', 'lead', '${NODE}', NULL), ('dev', 'role_bot', '${BOTS}', 'iyen'), ('receiver', 'program', NULL, 'iyen'), ('ops', 'program', NULL, 'iyen');
    INSERT INTO node_actor VALUES ('${NODE}', 'owner'), ('${NODE}', 'iyen'), ('${NODE}', 'receiver'), ('${NODE}', 'ops'), ('${BOTS}', 'dev'), ('${BOTS}', 'receiver');
    INSERT INTO repo_policy (repo, required) VALUES ('o/r', '{review}');`);
  return {
    sql, pg, sock,
    rows: text => JSON.parse(sql(`SELECT coalesce(json_agg(q), '[]') FROM (${text}) q`)),
    config: (user = 'mac') => ({host: sock, database: 'work', user}),
    stop() { try { pg('stop'); } catch {} for (const dir of [base, sock]) rmSync(dir, {recursive: true, force: true}); },
  };
}
/** A machine: its ~/.work, an inbox and lane records, all in one temporary folder. */
export function machine(t, {db, node = NODE, actor = 'iyen', ...more} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'wm-')), dir = join(home, '.work'), inbox = join(home, 'inbox'), state = join(home, 'state');
  for (const path of [dir, inbox, join(state, 'lanes'), join(state, 'outbound')]) mkdirSync(path, {recursive: true});
  const slack = join(home, 'slack-runtime.json');
  writeFileSync(slack, JSON.stringify({stateDir: state}));
  const cfg = {node, actor, inboxes: [inbox], lanes: [join(state, 'lanes')], turns: join(home, 'turns.jsonl'), ...(db ? {db} : {}), ...more};
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
  t.after(() => rmSync(home, {recursive: true, force: true}));
  return {home, dir, inbox, state, slack, cfg, lines: name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []};
}
export async function until(check, what = 'condition', ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await check();
    if (value) return value;
    await new Promise(done => setTimeout(done, 20));
  }
  throw new Error('timed out: ' + what);
}
