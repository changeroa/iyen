#!/usr/bin/env python3
"""백업과 되살리기 연습의 결과를 서버의 schedule에 적는다. 먼저 이 기기의 장부에 적고 보낸다. 못 보내면 다음에 함께 보낸다.
쓰는 법: record.py base|drill ok|bad [까닭]"""
import datetime, json, os, sqlite3, subprocess, sys

JOBS = {  # 키, 이름, 주기, 봐주는 시간
    'base': ('sch:work-db-base-backup', '작업 상태 DB 전체 백업', '1 day', '6 hours'),
    'drill': ('sch:work-db-restore-drill', '작업 상태 DB 되살리기 연습', '7 days', '6 hours'),
}
E = os.environ
job, result, detail = sys.argv[1], sys.argv[2], (sys.argv[3] if len(sys.argv) > 3 else '')
key, title, every, grace = JOBS[job]
assert result in ('ok', 'bad')
now = datetime.datetime.now(datetime.timezone.utc).isoformat()

db = sqlite3.connect(os.path.join(E['WORK_DB_DIR'], 'record.db'), isolation_level=None, timeout=30)
db.executescript('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS ev (seq INTEGER PRIMARY KEY, x TEXT NOT NULL, sent TEXT)')
db.execute('BEGIN IMMEDIATE')


def add(kind, tag, body):
    seq = db.execute('SELECT coalesce(max(seq), 0) + 1 FROM ev').fetchone()[0]
    db.execute('INSERT INTO ev VALUES (?, ?, NULL)', (seq, json.dumps(dict(
        seq=seq, key=f'{kind}:{key}:{tag}', kind=kind, subject=key, actor=E['WORK_DB_LOG_ACTOR'], at=now, body=body), ensure_ascii=False)))


setting = dict(title=title, holder=E['WORK_DB_HOLDER'], every=every, grace=grace)
last = db.execute("SELECT x FROM ev WHERE json_extract(x, '$.kind') = 'schedule.set' AND json_extract(x, '$.subject') = ? ORDER BY seq DESC LIMIT 1", (key,)).fetchone()
if not last or json.loads(last[0])['body'] != setting:
    add('schedule.set', now, setting)
add(f'schedule.{result}', now, {} if result == 'ok' else {'detail': detail[:300]})
db.execute('COMMIT')

db.execute('BEGIN IMMEDIATE')  # 두 작업이 같은 줄을 함께 보내지 않게
rows = db.execute('SELECT seq, x FROM ev WHERE sent IS NULL ORDER BY seq LIMIT 200').fetchall()
payload = json.dumps([json.loads(x) for _, x in rows], ensure_ascii=False)
assert '$ev$' not in payload
sql = f"SELECT seq, result, coalesce(detail, '') FROM work.sync('{E['WORK_DB_LOG_NODE']}', $ev${payload}$ev$::jsonb);"
conn = (f"host={E['WORK_DB_HOST']} port={E['WORK_DB_PORT']} dbname=work user={E['WORK_DB_LOG_USER']} "
        f"sslmode=verify-full sslrootcert={E['WORK_DB_CA']} connect_timeout=10")
out = subprocess.run(['psql', conn, '-XAtqw', '-F', '\t', '-v', 'ON_ERROR_STOP=1'], input=sql, capture_output=True, text=True, timeout=60)
if out.returncode:
    sys.exit(out.stderr.strip()[-300:])
answers = {int(r[0]): r[1:] for r in (line.split('\t') for line in out.stdout.splitlines())}
if any('seq_reused' in d for _, d in answers.values()):
    sys.exit('seq_reused: 이 기기의 장부가 새로 시작됐어요. 새 기기 이름으로 등록해 주세요')
for seq, _ in rows:
    db.execute('UPDATE ev SET sent = ? WHERE seq = ?', (':'.join(answers[seq]).rstrip(':'), seq))
db.execute('COMMIT')
bad = [f'{s}: {a}' for s, a in answers.items() if a[0] not in ('applied', 'duplicate')]
if bad:
    sys.exit('서버가 받지 않았어요: ' + '; '.join(bad))
