"""이미 설치된 스키마에 sql/upgrade/를 넣는 시험. 임시 DB에서만 돈다: test/run.sh upgrade
옛 스키마는 처음 배치한 커밋(#201)의 schema.sql을 git에서 꺼내 쓴다. 얕은 복제에서는 git fetch --unshallow가 먼저다."""
import glob, os, subprocess, sys
from db import *

FIRST = '7ba397c98937b7fa89d97fa58f161f24a5790869'
R = []


def ok(name, cond, info=''):
    R.append(bool(cond))
    print('통과' if cond else '실패', '|', name, '|', str(info).strip().replace('\n', ' / ')[:300])


def ev(seq, kind, subject, body, actor='iyen', at='2026-01-01T00:00:00Z'):
    return dict(seq=seq, key=f'{kind}:{subject}:{seq}', kind=kind, subject=subject, actor=actor, at=at, body=body)


def ob(**k):
    return dict(kind='deliver', title='일', holder='dev', due_in='1 hour', **k)


# 함수, 뷰, 표의 칸, 권한까지 모두 견준다
SHAPE = """SELECT pg_get_functiondef(p.oid) || coalesce(p.proacl::text, '-') || p.proowner FROM pg_proc p WHERE pronamespace = 'work'::regnamespace ORDER BY p.oid::regprocedure::text;
SELECT c.relname, c.relkind, c.relacl, CASE WHEN relkind = 'v' THEN pg_get_viewdef(c.oid) END, (SELECT string_agg(attname || ' ' || atttypid::regtype, ',' ORDER BY attnum) FROM pg_attribute WHERE attrelid = c.oid AND attnum > 0 AND NOT attisdropped) FROM pg_class c WHERE relnamespace = 'work'::regnamespace ORDER BY 1"""
ROWS = "SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (SELECT 'e' || e::text t FROM work.event e UNION ALL SELECT 'o' || o::text FROM work.obligation o UNION ALL SELECT 'r' || r::text FROM work.run r UNION ALL SELECT 'h' || h::text FROM work.hold h UNION ALL SELECT 'a' || a::text FROM work.alert a) q"
RULES = "SELECT string_agg(rule || ' ' || subject, ', ' ORDER BY rule, subject) FROM work.problems('2026-01-03T01:00:00Z') WHERE rule IN ('wait_overdue', 'run_handed_open')"
SAVE = """SELECT pg_get_functiondef(p::regprocedure) || ';' FROM unnest('{"work.claim(text,text,interval,timestamptz)",work.fields(text),work.apply_event(work.event),work.problems(timestamptz),"work.merge_blockers(text,text)","work.final_check(text,bigint,text,text,timestamptz)"}'::text[]) p;
SELECT 'CREATE OR REPLACE VIEW work.v_decisions AS ' || pg_get_viewdef('work.v_decisions'::regclass)"""   # README 8절의 1)

old = subprocess.run(['git', '-C', HERE, 'show', f'{FIRST}:work-db/server/sql/schema.sql'], check=True, capture_output=True, text=True).stdout
files = sorted(glob.glob(os.path.join(SERVER, 'sql', 'upgrade', '*.sql')))
reset('fresh')
psql('CREATE DATABASE old', 'postgres')
psql(old, 'old')
psql(open(os.path.join(HERE, 'seed.sql')).read(), 'old')
psql(f"""SELECT * FROM work.sync('node-a', {q([ev(1, 'decision.asked', 'dec:x', dict(title='고를 것'))] + [ev(i, 'ob.open', f'ob:{i}', ob(wait_decision='dec:x')) for i in (2, 3, 4, 5)]
    + [ev(6, 'ob.cancelled', 'ob:5', dict(why='그만')), ev(7, 'ob.open', 'ob:h', ob()), ev(8, 'run.started', 'run:h', dict(kind='lane', ob_id='ob:h')), ev(9, 'run.ended', 'run:h', dict(outcome='handed')),
       ev(10, 'ob.open', 'ob:held', ob()), ev(11, 'hold.set', 'hold:1', dict(resource='ob:held', reason='승인 전 금지'))])})""", 'old')
psql("SELECT work.watch('2026-01-03T01:00:00Z')", 'old')
shape, rows, before = psql(SHAPE, 'old'), psql(ROWS, 'old'), psql(RULES, 'old').strip()
saved = psql(SAVE, 'old')
psql("INSERT INTO work.repo_policy (repo, required, ci_required) VALUES ('IYENTeam/memoryown', '{review}', false)", 'old')
ok('옛 스키마에서는 셋 다 울리지 않고 blocks가 취소된 일까지 센다', before == '' and psql('SELECT blocks FROM work.v_decisions', 'old').strip() == '4', before)


def upgrade():
    for f in files:
        psql(open(f).read(), 'old')


upgrade()
ok('적용하면 함수, 뷰, 칸, 권한이 새로 설치한 것과 똑같다', files and psql(SHAPE, 'old') == psql(SHAPE, 'fresh') != shape, [os.path.basename(f) for f in files])
ok('있던 기록은 그대로다', psql(ROWS, 'old') == rows)
POLICY = "SELECT string_agg(concat_ws(' ', repo, required, ci_required, renamed_to), ', ' ORDER BY repo) FROM work.repo_policy WHERE repo ~ 'memoryown|spdy'"
policy = psql(POLICY, 'old').strip()
ok('옛 이름은 남기고 새 이름을 CI 필수로 더한다', policy == 'IYENTeam/memoryown {review} f changeroa/spdy.ai, changeroa/spdy.ai {review} t', policy)
after = psql(RULES, 'old').strip()
ok('있던 기록에서 새 규칙이 바로 울리고 blocks는 열린 일만 센다', after == 'run_handed_open run:h, wait_overdue dec:x' and psql('SELECT blocks FROM work.v_decisions', 'old').strip() == '3', after)
r = psql("SELECT work.claim('ob:held', 'run:t')", 'old', check=False)
ok('막음이 있는 일은 잡히지 않는다', 'held: 승인 전 금지' in r[2], r[2])
upgrade()
ok('다시 돌려도 같다', psql(SHAPE, 'old') == psql(SHAPE, 'fresh') and psql(ROWS, 'old') == rows and psql(POLICY, 'old').strip() == policy)
psql('BEGIN; DROP FUNCTION work.final_check(text,bigint,text,text,timestamptz,text); ALTER TABLE work.verdict DROP COLUMN received; ALTER TABLE work.change DROP COLUMN author; ALTER TABLE work.effect DROP COLUMN settled_no; DROP SEQUENCE work.effect_settled; REVOKE SELECT ON work.repo_policy FROM work_node, work_watch, work_read; DROP FUNCTION work.observe(text,jsonb,timestamptz), work.sessions(timestamptz); DROP VIEW work.v_window_link, work.v_window_candidate, work.v_current_run; DROP TABLE work.window, work.window_scan; ALTER TABLE work.repo_policy DROP COLUMN renamed_to;' + saved + '''; REVOKE ALL ON FUNCTION work.final_check(text,bigint,text,text,timestamptz) FROM PUBLIC;
  GRANT EXECUTE ON FUNCTION work.final_check(text,bigint,text,text,timestamptz) TO work_node; COMMIT;''', 'old')
ok('남겨 둔 정의로 되돌리면 처음과 똑같다', psql(SHAPE, 'old') == shape)
print(sum(R), '/', len(R))
sys.exit(not all(R))
