import json, os, subprocess

HERE = os.path.dirname(os.path.abspath(__file__))
SOCK = os.environ['WORK_DB_TEST_SOCK']  # run.sh가 띄운 임시 DB의 소켓 폴더
SERVER = os.path.join(HERE, '..', 'server')
os.environ.setdefault('PGOPTIONS', '-c lock_timeout=5s -c statement_timeout=5s')


def psql(sql, db='aw', check=True, user='postgres'):
    r = subprocess.run(['psql', '-h', SOCK, '-U', user, '-d', db, '-qAtX', '-F', '\t', '-v', 'ON_ERROR_STOP=1'], input=sql, capture_output=True, text=True)
    if check and r.returncode:
        raise RuntimeError(r.stderr[-1500:])
    return r.stdout if check else (r.returncode, r.stdout, r.stderr)


def reset(db='aw'):
    psql(f'DROP DATABASE IF EXISTS {db} WITH (FORCE)', 'postgres')
    psql(f'CREATE DATABASE {db}', 'postgres')
    psql(open(os.path.join(SERVER, 'sql', 'schema.sql')).read(), db)
    psql(open(os.path.join(HERE, 'seed.sql')).read(), db)


def pg(action):
    subprocess.run([os.path.join(HERE, 'tmp-pg.sh'), action], check=True)


def D(cmd):  # 백업을 떠서 되살리는 것은 전체 되돌리기라 문장 제한을 풀고 바깥에서 30초로 끊는다
    subprocess.run(cmd, shell=True, check=True, timeout=30, env={**os.environ, 'PGHOST': SOCK, 'PGUSER': 'postgres', 'PGOPTIONS': ''})


def q(o):
    return '$J$' + json.dumps(o, ensure_ascii=False) + '$J$::jsonb'
