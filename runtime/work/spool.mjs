// The machine's own ledger. An event is numbered and on disk here before anyone is told it was recorded; sending comes later.
import {DatabaseSync} from 'node:sqlite';

const KEEP_MS = 30 * 24 * 3600_000;
// PostgreSQL refuses a whole batch for one NUL or one half of a surrogate pair.
const clean = value => typeof value === 'string' ? value.replaceAll('\0', '').toWellFormed() :
  Array.isArray(value) ? value.map(clean) :
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, clean(v)])) : value;
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const content = ({kind, subject, actor, body}) => JSON.stringify(canonical({kind, subject, actor, body}));

export class Spool {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS ev (seq INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, subject TEXT NOT NULL, x TEXT NOT NULL, sent TEXT, sent_at INTEGER);
      CREATE INDEX IF NOT EXISTS ev_subject ON ev (subject);
      CREATE INDEX IF NOT EXISTS ev_unsent ON ev (seq) WHERE sent IS NULL;
      CREATE TABLE IF NOT EXISTS scanned (key TEXT PRIMARY KEY, kind TEXT NOT NULL, subject TEXT NOT NULL, found_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
    const sql = text => this.db.prepare(text);
    this.sql = {
      byKey: sql('SELECT seq, key, x, sent FROM ev WHERE key = ?'),
      add: sql('INSERT INTO ev (seq, key, kind, subject, x) SELECT coalesce(max(seq), 0) + 1, ?, ?, ?, ? FROM ev'),
      unsent: sql('SELECT seq, x FROM ev WHERE sent IS NULL ORDER BY seq LIMIT ?'),
      mark: sql('UPDATE ev SET sent = ?, sent_at = ? WHERE seq = ?'),
      ofSubject: sql('SELECT seq, x, sent FROM ev WHERE subject = ? ORDER BY seq'),
      mine: sql('INSERT OR IGNORE INTO scanned VALUES (?, ?, ?, ?)'),
      theirs: sql('DELETE FROM scanned WHERE key = ?'),
      get: sql('SELECT v FROM meta WHERE k = ?'),
      set: sql('INSERT INTO meta VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v'),
    };
  }
  /**
   * All or none, committed before it returns. A known key is not written again; `clash` says its content differs.
   * `scanned`: workd read these from the files because no program had recorded them. A key is kept as such until a
   * program's own record of it arrives, which may be after the look (a slow hook, a fallback file not yet read).
   * An event with `backfill` is a program repeating an earlier step along with its own: it is not that step's record, so
   * it leaves the mark, and makes one when the step is new and no older than `since`.
   */
  write(events, {scanned = false, since} = {}) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = events.map(raw => {
        const event = {key: raw.key, kind: raw.kind, subject: raw.subject, actor: raw.actor, at: raw.at, body: clean(raw.body ?? {})};
        for (const name of ['key', 'kind', 'subject', 'actor', 'at']) if (typeof event[name] !== 'string' || !event[name]) throw new TypeError(`event_${name}_required`);
        const old = this.sql.byKey.get(event.key);
        const filled = scanned || (raw.backfill && Date.parse(event.at) >= since);
        if (!scanned && !raw.backfill) this.sql.theirs.run(event.key);
        else if (filled && !old) this.sql.mine.run(event.key, event.kind, event.subject, Date.now());
        if (old) return {key: event.key, seq: old.seq, known: true, ...(content(JSON.parse(old.x)) === content(event) ? {} : {clash: true})};
        this.sql.add.run(event.key, event.kind, event.subject, JSON.stringify(event));
        return {key: event.key, seq: this.sql.byKey.get(event.key).seq};
      });
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /** What only the look at the files or a later step's program recorded: the step's own program missed it. */
  scanned() { return this.db.prepare('SELECT key, kind, subject FROM scanned').all(); }
  has(key) { return this.sql.byKey.get(key) !== undefined; }
  result(key) {
    const row = this.sql.byKey.get(key);
    return row && {key, seq: row.seq, event: JSON.parse(row.x), sent: row.sent};
  }
  history(subject) { return this.sql.ofSubject.all(subject).map(({seq, x, sent}) => ({seq, ...JSON.parse(x), sent})); }
  batch(size) { return this.sql.unsent.all(size).map(({seq, x}) => ({seq, ...JSON.parse(x)})); }
  /** Marks what the database answered for. */
  mark(results, now = Date.now()) {
    this.db.exec('BEGIN IMMEDIATE');
    try { for (const [seq, sent] of results) this.sql.mark.run(sent, now, seq); this.db.exec('COMMIT'); }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  pending() { return this.db.prepare('SELECT count(*) n FROM ev WHERE sent IS NULL').get().n; }
  last() { return this.db.prepare('SELECT coalesce(max(seq), 0) n FROM ev').get().n; }
  /** After a restore the database is behind: everything past what it has goes out again. */
  resend(after) { return this.db.prepare('UPDATE ev SET sent = NULL WHERE seq > ? AND sent IS NOT NULL').run(after).changes; }
  /** Messages, runs and posts go after 30 days. The newest row always stays, or numbering would start over. */
  prune(now = Date.now()) {
    this.db.prepare('DELETE FROM scanned WHERE found_at < ?').run(now - KEEP_MS);
    return this.db.prepare("DELETE FROM ev WHERE sent_at < ? AND seq < (SELECT max(seq) FROM ev) AND (kind GLOB 'message.*' OR kind GLOB 'run.*' OR kind GLOB 'effect.*' OR kind IN ('schedule.ok', 'schedule.bad'))").run(now - KEEP_MS).changes;
  }
  *all() { for (const {seq, x} of this.db.prepare('SELECT seq, x FROM ev ORDER BY seq').iterate()) yield {seq, ...JSON.parse(x)}; }
  get(name) { const row = this.sql.get.get(name); return row ? JSON.parse(row.v) : undefined; }
  set(name, value) { this.sql.set.run(name, JSON.stringify(value)); }
  close() { this.db.close(); }
}
