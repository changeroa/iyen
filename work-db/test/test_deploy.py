"""설치 스크립트, 접속 거절, 백업, 슬롯을 잃은 뒤의 회복, 되살리기를 임시 서버에 대고 실제로 돌린다: test/run.sh deploy
접속 기기 세 대는 127.0.0.11~13으로 흉내 낸다. 모든 값은 지어낸 것이다."""
import datetime, json, os, pathlib, re, shutil, signal, socket, subprocess, sys, threading, time

HERE = pathlib.Path(__file__).resolve().parent
TOP = pathlib.Path(os.environ['WORK_DB_TEST_DIR'])
SOCK = os.environ['WORK_DB_TEST_SOCK']
SRV, BIN, HOME = TOP / 'server', HERE.parent / 'backup' / 'bin', TOP / 'backup'
A, B, C, OTHER = '127.0.0.11', '127.0.0.12', '127.0.0.13', '127.0.0.99'
results, captured = [], []


def ok(name, cond, info=''):
    results.append(bool(cond))
    print('통과' if cond else '실패', '|', name, '|', str(info).strip().replace('\n', ' / ')[:300], flush=True)


def run(*cmd, env=None, check=False, input=None, timeout=300):
    r = subprocess.run([str(c) for c in cmd], env={**os.environ, **(env or {})}, input=input, capture_output=True, text=True, timeout=timeout)
    captured.append(r.stdout + r.stderr)
    if check and r.returncode:
        raise RuntimeError(f'{cmd}: {r.stdout[-800:]}{r.stderr[-1500:]}')
    return r


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def forward(source, port):
    """source 주소에서 온 것처럼 서버에 붙는 통로. 서버가 보는 접속 주소를 바꾼다."""
    listener = socket.create_server(('127.0.0.1', 0))

    def pump(a, b):
        try:
            while data := a.recv(65536):
                b.sendall(data)
        except OSError:
            pass
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass

    def loop():
        while True:
            c, _ = listener.accept()
            try:
                s = socket.create_connection(('127.0.0.1', port), source_address=(source, 0))
            except OSError:
                c.close()
                continue
            for pair in ((c, s), (s, c)):
                threading.Thread(target=pump, args=pair, daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()
    return listener.getsockname()[1]


# ── 설치: 주소 확인, 인증서, pg_hba
PORT = free_port()
shutil.copytree(HERE.parent / 'server', SRV, ignore=shutil.ignore_patterns('data', 'secrets', 'ca', 'tls', '.env', '*.conf.local'))
(SRV / 'accounts.conf').write_text(f'''# 시험
work_node_a node node-a {A} 3min
work_node_b node node-b {B} 3min
work_node_c node node-c {C} 3min
work_backup backup - {C} -
work_backup_log ops node-c-ops {C} 2days
''')
(SRV / 'actors.conf').write_text('owner owner - - node-a\niyen lead node-a - node-a\nrole-one role_bot node-b iyen node-b\nops program - iyen node-a,node-c-ops\n')
env_file = SRV / '.env'
refused = []
for addr in ('', '0.0.0.0', '8.8.8.8', '100.128.0.1'):
    env_file.write_text(f'WORK_PG_ADDR={addr}\nWORK_PG_PORT={PORT}\n')
    refused.append(run(SRV / 'bin/prepare.sh').returncode != 0)
ok('빈 주소, 0.0.0.0, 공인 주소로는 준비가 안 된다', all(refused), refused)
env_file.write_text(f'WORK_PG_ADDR=127.0.0.1\nWORK_PG_PORT={PORT}\n')
run(SRV / 'bin/prepare.sh', check=True)
crt = (SRV / 'conf/tls/server.crt').read_text()
run(SRV / 'bin/prepare.sh', check=True)
ok('준비를 두 번 해도 인증서가 그대로다', (SRV / 'conf/tls/server.crt').read_text() == crt)
ok('개인 열쇠와 pg_hba.conf는 0600', all((SRV / p).stat().st_mode & 0o777 == 0o600 for p in ('ca/ca.key', 'conf/tls/server.key', 'conf/pg_hba.conf', 'secrets/superuser')))

# ── 임시 서버: 관리자 소켓 한 줄만 다르고 나머지는 만든 pg_hba.conf 그대로
(TOP / 'hba.conf').write_text(f"local all postgres trust\ninclude \"{SRV}/conf/pg_hba.conf\"\n")
wrapper = TOP / 'admin'
wrapper.write_text(f'#!/bin/sh\nexec psql -h {SOCK} -p {PORT} -U postgres "$@"\n')
wrapper.chmod(0o700)
os.environ['WORK_PG_PSQL'] = str(wrapper)
EXTRA = f"""listen_addresses = '127.0.0.1'
port = {PORT}
ssl = on
ssl_cert_file = '{SRV}/conf/tls/server.crt'
ssl_key_file = '{SRV}/conf/tls/server.key'
max_slot_wal_keep_size = 32MB
min_wal_size = 32MB
max_wal_size = 64MB
"""
tmp_pg = HERE / 'tmp-pg.sh'
run(tmp_pg, 'init', env={'EXTRA': EXTRA}, check=True)
subprocess.run([tmp_pg, 'start'], check=True)


def admin(sql, db='work'):
    return run(wrapper, '-d', db, '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql, check=True).stdout.strip()


show = {k: admin(f'SHOW {k}', 'postgres') for k in ('data_checksums', 'synchronous_commit', 'wal_level', 'max_connections', 'ssl', 'server_version')}
ok('설정: 체크섬, 동기 커밋, replica, 60개', (show['data_checksums'], show['synchronous_commit'], show['wal_level'], show['max_connections'], show['ssl']) == ('on', 'on', 'replica', '60', 'on'), show)
r = run(SRV / 'bin/install-schema.sh', check=True)
ok('표 23개가 올라간다', '표 23개' in r.stdout, r.stdout)
r = run(SRV / 'bin/install-schema.sh')
ok('두 번 올리면 아무것도 바꾸지 않고 멈춘다', r.returncode and '이미' in r.stderr, r.stderr)

# ── 계정과 비밀번호
LOGINS = ['work_node_a', 'work_node_b', 'work_node_c', 'work_backup', 'work_backup_log']


def password(login):
    return (SRV / f'secrets/{login}.pgpass').read_text().strip().split(':')[4]


run(SRV / 'bin/make-accounts.sh', check=True)
pw = {l: password(l) for l in LOGINS}
ok('비밀번호가 계정마다 다르고 파일은 0600', len(set(pw.values())) == 5 and all(len(p) == 64 for p in pw.values()) and all((SRV / f'secrets/{l}.pgpass').stat().st_mode & 0o777 == 0o600 for l in LOGINS))
run(SRV / 'bin/make-accounts.sh', check=True)
ok('다시 돌려도 있는 비밀번호는 그대로다', pw == {l: password(l) for l in LOGINS})
ok('비밀번호는 scram으로 저장되고 관리자는 비밀번호가 없다', admin("SELECT bool_and(rolpassword LIKE 'SCRAM-SHA-256$%') FROM pg_authid WHERE rolcanlogin AND rolname <> 'postgres'") == 't' and admin("SELECT rolpassword IS NULL FROM pg_authid WHERE rolname = 'postgres'") == 't')

# ── 접속: 기기 주소, TLS, 비밀번호가 모두 맞아야 한다
fwd = {a: forward(a, PORT) for a in (A, B, C, OTHER)}
run('openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=other', '-keyout', TOP / 'other.key', '-out', TOP / 'other.crt', check=True)


def connect(login, source, sql='SELECT 1', db='work', secret=None, mode='verify-full', ca=SRV / 'ca/ca.crt', host='127.0.0.1', extra=''):
    return run('psql', f'host={host} port={fwd[source]} user={login} dbname={db} sslmode={mode} sslrootcert={ca} {extra}', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql, env={'PGPASSWORD': secret or pw.get(login, 'x')})


def denied(r, *words):
    return r.returncode != 0 and any(w in r.stderr for w in words)


ok('세 기기는 TLS와 비밀번호로 붙는다', all(connect(l, a).stdout.strip() == '1' for l, a in (('work_node_a', A), ('work_node_b', B), ('work_node_c', C), ('work_backup_log', C))), connect('work_node_a', A, "SELECT version FROM pg_stat_ssl WHERE pid = pg_backend_pid()").stdout)
bad = {
    '적히지 않은 주소': (connect('work_node_a', OTHER), 'pg_hba.conf rejects'),
    '다른 기기의 주소': (connect('work_node_a', B), 'pg_hba.conf rejects'),
    'TLS 없이': (connect('work_node_a', A, mode='disable'), 'pg_hba.conf rejects'),
    '틀린 비밀번호': (connect('work_node_a', A, secret='wrong'), 'password authentication failed'),
    '다른 기기의 비밀번호': (connect('work_node_a', A, secret=pw['work_node_b']), 'password authentication failed'),
    '관리자를 바깥에서': (connect('postgres', A, db='postgres'), 'pg_hba.conf rejects'),
    '다른 DB': (connect('work_node_a', A, db='postgres'), 'pg_hba.conf rejects'),
    '복제 계정으로 표': (connect('work_backup', C), 'pg_hba.conf rejects'),
    '기기 계정으로 복제': (connect('work_node_c', C, 'IDENTIFY_SYSTEM', extra='replication=true'), 'pg_hba.conf rejects'),
    '남의 CA(클라이언트가 거절)': (connect('work_node_a', A, ca=TOP / 'other.crt'), 'certificate verify failed'),
    '인증서와 다른 주소(클라이언트가 거절)': (connect('work_node_a', A, host='db.example', extra='hostaddr=127.0.0.1'), 'does not match host name'),
}
for name, (r, word) in bad.items():
    ok(f'거절: {name}', denied(r, word), r.stderr.splitlines()[0] if r.stderr else r.stdout)

# ── 권한
def sync(login, source, node, events):
    return connect(login, source, f"SELECT result, coalesce(detail, '') FROM work.sync('{node}', $J${json.dumps(events, ensure_ascii=False)}$J$::jsonb)")


def event(seq, actor='iyen', prefix='a'):
    return dict(seq=seq, key=f'ob.open:ob:{prefix}{seq}:1', kind='ob.open', subject=f'ob:{prefix}{seq}', actor=actor, at='2026-01-01T00:00:00Z',
                body=dict(kind='deliver', title='지어낸 일', holder='iyen', due_in='1 hour'))


writes = [connect('work_node_a', A, s) for s in ("INSERT INTO work.ticket VALUES ('T','Ready','x',now(),now())", "UPDATE work.node SET last_seq = 9", 'DELETE FROM work.event', "UPDATE work.node_actor SET actor_id = 'owner'", 'CREATE TABLE work.x (a int)', 'CREATE TEMP TABLE x (a int)')]
ok('기기 계정은 표에 직접 쓰지 못한다', all(denied(r, 'permission denied') for r in writes), [r.stderr.split('ERROR:')[-1].strip().splitlines()[0] for r in writes])
ok('다른 기기 이름으로 적지 못한다', denied(sync('work_node_a', A, 'node-b', [event(1)]), 'node_mismatch') and denied(connect('work_node_a', A, "SELECT work.beat('node-b', '[]')"), 'node_mismatch'))
ok('허락되지 않은 이름으로 적지 못한다', 'actor_not_allowed' in sync('work_node_b', B, 'node-b', [event(1, 'owner', 'b')]).stdout)
ok('제 이름으로는 적힌다', sync('work_node_a', A, 'node-a', [event(i) for i in range(1, 201)]).stdout.count('applied') == 200)
ok('되살릴 지점은 백업 기기 계정만 찍는다', denied(connect('work_node_a', A, "SELECT work_ops.mark('x')"), 'permission denied'))

# ── 백업
HOME.mkdir()
(TOP / 'pgpass').write_text(f'127.0.0.1:{fwd[C]}:*:work_backup:{pw["work_backup"]}\n127.0.0.1:{fwd[C]}:*:work_backup_log:{pw["work_backup_log"]}\n')
(TOP / 'pgpass').chmod(0o600)
conf = (HERE.parent / 'backup/backup.env.example').read_text()
for k, v in dict(HOST='127.0.0.1', PORT=fwd[C], CA=SRV / 'ca/ca.crt', PASSFILE=TOP / 'pgpass', DIR=HOME, PG=os.environ['WORK_DB_PG']).items():
    conf = re.sub(rf'^WORK_DB_{k}=.*$', f'WORK_DB_{k}={v}', conf, flags=re.M)
(TOP / 'backup.env').write_text(conf + 'WORK_DB_RETRY=2\n')
os.environ['WORK_DB_CONF'] = str(TOP / 'backup.env')


class Receiver:
    """systemd의 Restart=always 흉내. 멈추면 딸린 것까지 끈다."""
    def __enter__(self):
        self.on, self.log = True, open(TOP / 'receive.log', 'a')
        self.t = threading.Thread(target=self.loop, daemon=True)
        self.t.start()
        return self

    def loop(self):
        while self.on:
            self.p = subprocess.Popen([BIN / 'receivewal.sh'], stdout=self.log, stderr=self.log, start_new_session=True)
            self.p.wait()
            try:
                os.killpg(self.p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            time.sleep(1)

    def __exit__(self, *_):
        self.on = False
        os.killpg(self.p.pid, signal.SIGTERM)
        self.t.join()


def until(f, seconds=60):
    for _ in range(seconds * 5):
        if f():
            return True
        time.sleep(.2)
    return False


def bases(chain=None):
    return sorted(p for p in ((chain or HOME / 'current').resolve() / 'base').glob('2*Z'))


def chains():
    return sorted((HOME / 'chains').iterdir())


def slot():
    return admin("SELECT coalesce(wal_status, '-') || ' ' || active FROM pg_replication_slots")


def drill(env=None):
    r = run(BIN / 'drill.sh', env=env)
    return r, json.loads(r.stdout.splitlines()[-1])


def stamp(**ago):
    return (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(**ago)).strftime('%Y%m%dT%H%M%SZ')


seq = 200


def more(n):
    global seq
    r = sync('work_node_a', A, 'node-a', [event(i) for i in range(seq + 1, seq + n + 1)])
    assert r.stdout.count('applied') == n, r.stderr
    seq += n


recorded = lambda job: admin(f"SELECT coalesce(last_ok_at::text, '-') || ' | ' || coalesce(last_detail, '-') FROM work.schedule WHERE schedule_id = 'sch:work-db-{job}'")
with Receiver():
    ok('처음 켜면 슬롯과 전체 백업이 저절로 생긴다', until(lambda: (HOME / 'current').exists() and bases()) and until(lambda: slot() == 'reserved true'), slot())
    ok('전체 백업 결과가 schedule에 적힌다', until(lambda: recorded('base-backup') not in ('',) and not recorded('base-backup').startswith('-')), recorded('base-backup'))
    yesterday = bases()[0].with_name(stamp(hours=24))      # 전날 받은 것으로 친다
    bases()[0].rename(yesterday)
    more(300)
    time.sleep(1.1)
    r = run(BIN / 'basebackup.sh')
    ok('날마다 받는 전체 백업이 하나 더 쌓인다', r.returncode == 0 and len(bases()) == 2, r.stderr)
    more(500)
    r, d = drill()
    ok('되살리기 연습: 전날 백업과 변경 기록으로 되살린 표 23개의 건수가 원본과 같다', d['ok'] and d['base'] == yesterday.name and len(d['counts']) == 23 and d['counts']['obligation'] == 1000, {k: d[k] for k in ('ok', 'base', 'restore_ms', 'total_ms', 'detail')} | {'event': d['counts']['event'], 'obligation': d['counts']['obligation']})
    ok('연습 결과가 schedule에 적히고 임시 DB는 지워진다', not recorded('restore-drill').startswith('-') and not (HOME / 'drill').exists(), recorded('restore-drill'))

    # 쓰는 중에도 정확한가, 다르면 정말 실패하나
    writing, wrote = True, []

    def writer():
        while writing:
            more(5)
            wrote.append(time.time())
    w = threading.Thread(target=writer)
    w.start()
    time.sleep(1)
    t0 = time.time()
    r, d = drill()
    t1 = time.time()
    writing = False
    w.join()
    ok('기록이 계속 들어오는 동안 연습해도 건수가 정확히 같다', d['ok'] and sum(t0 < t < t1 for t in wrote) > 3, f"연습하는 동안 쓴 묶음 {sum(t0 < t < t1 for t in wrote)}개, 지점의 일 {d['counts']['obligation']}개, 끝난 뒤 {seq}개, {d['detail']}")
    shutil.copytree(BIN, TOP / 'bin2')
    (TOP / 'bin2/counts.sql').write_text((BIN / 'counts.sql').read_text().replace("'SELECT count(*) AS n FROM work.%I'", "'SELECT count(*) + (''%1$s'' = ''alert'')::int AS n FROM work.%1$I'"))
    r = run(TOP / 'bin2/drill.sh')
    ok('한 표의 건수가 하나만 달라도 연습이 실패한다', r.returncode and '표별 건수' in json.loads(r.stdout.splitlines()[-1])['detail'], r.stderr[-200:])
    r, d = drill()
    ok('바로 이어 연습해도 제 지점까지 되살린다', d['ok'], d['detail'])

    # 끝까지, 그리고 어느 시각까지
    time.sleep(1)
    moment = admin('SELECT clock_timestamp()')
    n_then = int(admin('SELECT count(*) FROM work.event'))
    time.sleep(1)
    more(50)
    lsn = admin('SELECT pg_current_wal_flush_lsn()')
    until(lambda: admin(f"SELECT flush_lsn >= '{lsn}' FROM pg_stat_replication WHERE application_name = 'pg_receivewal'") == 't')
    got = {}
    for tag, args in (('끝까지', []), ('시각까지', ['--until-time', moment])):
        r = run(BIN / 'restore.sh', '--out', TOP / tag, *args)
        got[tag] = run('psql', '-h', TOP / tag / 'sock', '-U', 'postgres', '-d', 'work', '-XAtqc', 'SELECT count(*) FROM work.event').stdout.strip() if r.returncode == 0 else r.stderr
        run(BIN / 'restore.sh', '--stop', TOP / tag)
        shutil.rmtree(TOP / tag)
    ok('아직 다 차지 않은 마지막 조각까지, 또는 고른 시각까지 되살린다', got == {'끝까지': str(n_then + 50), '시각까지': str(n_then)}, (got, n_then))

    # 보관 14일
    now_base = bases()[-1]
    keep, old = now_base.with_name(stamp(days=13)), now_base.with_name(stamp(days=15))
    yesterday.rename(old)
    shutil.copytree(now_base, keep)
    first = re.search(r'file (\w+)', (old / 'backup_label').read_text())[1]
    had = (HOME / 'current/wal' / first).exists()
    time.sleep(1.1)
    run(BIN / 'basebackup.sh', check=True)
    ok('14일이 지난 백업과 그것만 쓰던 변경 기록을 지우고 13일 된 것은 남긴다', had and not old.exists() and keep.exists() and not (HOME / 'current/wal' / first).exists() and len(bases()) == 3, [b.name for b in bases()])

# ── 백업 기기가 꺼진 동안
r, d = drill({'WORK_DB_WAIT': '3'})
ok('받는 쪽이 멈춰 있으면 연습이 실패로 적힌다', not d['ok'] and '변경 기록' in recorded('restore-drill'), (d['detail'], recorded('restore-drill')))
before = chains()
for _ in range(20):
    admin("SELECT count(pg_logical_emit_message(false, 'test', repeat('x', 1000000))) FROM generate_series(1, 16)")
    admin('SELECT pg_switch_wal()')
    admin('CHECKPOINT')
size = int(admin('SELECT sum(size) FROM pg_ls_waldir()')) // 2**20
ok('320MB를 써도 서버에 쌓이는 변경 기록은 상한(시험 32MB + max_wal_size 64MB)쯤에서 멈추고 슬롯을 버린다', slot().startswith('lost') and size <= 128, f'{slot()}, {size}MB')
more(100)
subprocess.run([tmp_pg, 'stop'], check=True)
r = run(BIN / 'receivewal.sh')
ok('서버에 못 붙는 것을 슬롯을 잃은 것으로 보지 않는다', r.returncode != 0 and chains() == before and (HOME / 'current').resolve() == before[-1], r.stderr)
subprocess.run([tmp_pg, 'start'], check=True)
with Receiver():
    ok('다시 켜지면 새 슬롯, 새 묶음, 새 전체 백업이 저절로 생긴다', until(lambda: len(chains()) == 2 and (HOME / 'current').resolve() != before[-1] and bases()) and until(lambda: slot() == 'reserved true'), ((HOME / 'current/why').read_text(), slot()))
    more(100)
    r, d = drill()
    ok('새 묶음으로 되살리면 건수가 원본과 같다', d['ok'], {k: d[k] for k in ('ok', 'base', 'restore_ms', 'total_ms', 'detail')})
    ok('옛 묶음의 백업도 보관 날까지 남는다', len(bases(before[-1])) == 3)
with Receiver():
    ok('그냥 껐다 켜면 묶음을 그대로 잇는다', until(lambda: slot() == 'reserved true') and len(chains()) == 2)
(HOME / 'current').unlink()      # 슬롯을 만들다 죽은 모양: current가 없고 슬롯만 있다
time.sleep(1.1)
with Receiver():
    ok('새 묶음을 만들다 죽었어도 처음부터 다시 만든다', until(lambda: len(chains()) == 3 and (HOME / 'current').exists() and bases()))

# ── 서버를 잃은 경우: 되살린 데이터로 서버를 바꿔 끼운다(README의 순서)
with Receiver():
    until(lambda: slot() == 'reserved true')
    more(30)
    lsn = admin('SELECT pg_current_wal_flush_lsn()')
    until(lambda: admin(f"SELECT flush_lsn >= '{lsn}' FROM pg_stat_replication WHERE application_name = 'pg_receivewal'") == 't')
subprocess.run([tmp_pg, 'stop'], check=True)
(TOP / 'data').rename(TOP / 'data.lost')
run(BIN / 'restore.sh', '--out', TOP / 'new', check=True)
run(BIN / 'restore.sh', '--stop', TOP / 'new', check=True)
(TOP / 'new/data').rename(TOP / 'data')
subprocess.run([tmp_pg, 'start'], check=True)
admin('SELECT count(*) FROM work.after_restore()')
n = admin('SELECT count(*) FROM work.obligation')
ok('되살린 데이터로 서버를 바꿔 끼우면 기록과 계정이 그대로고 명령은 막혀 있다', n == str(seq) and 'restoring' in connect('work_node_a', A, "SELECT work.claim('ob:a1', 'run:x')").stderr, f'{n}/{seq}')
count = len(chains())
with Receiver():
    ok('서버를 바꿔 끼운 뒤에도 백업이 새 묶음으로 이어진다', until(lambda: len(chains()) == count + 1 and (HOME / 'current').exists() and bases()) and drill()[1]['ok'], (HOME / 'current/why').read_text())

# ── 비밀번호 하나만 바꾸기
run(SRV / 'bin/make-accounts.sh', '--rotate', 'work_node_a', check=True)
ok('새는 비밀번호 하나만 바꾼다', denied(connect('work_node_a', A), 'password authentication failed') and connect('work_node_a', A, secret=password('work_node_a')).stdout.strip() == '1' and connect('work_node_b', B).stdout.strip() == '1')
secrets = set(pw.values()) | {password('work_node_a'), (SRV / 'secrets/superuser').read_text().strip()}
logs = ''.join(captured) + (TOP / 'log').read_text() + (TOP / 'receive.log').read_text() + (HOME / 'drill.jsonl').read_text()
ok('비밀번호가 화면, 서버 로그, 백업 로그 어디에도 없다', not any(s in logs for s in secrets), f'{len(logs)}자에서 찾음')
print(sum(results), '/', len(results))
sys.exit(not all(results))
