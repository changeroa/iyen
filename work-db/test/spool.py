"""로컬 장부 견본. 먼저 이 기기 디스크에 적고(성공해야 일이 진행), 뒤에서 번호 순서대로 보낸다. 실제 구현은 runtime에 같은 모양으로 넣는다."""
import sqlite3,json,datetime,time,random
class KeyClash(Exception): pass
class Spool:
    def __init__(s,path,node):
        s.node=node; s.c=sqlite3.connect(path,isolation_level=None)
        s.c.executescript("PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS ev(seq INTEGER PRIMARY KEY,key TEXT UNIQUE,x TEXT,sent TEXT)")
    def write(s,key,kind,subject,actor,at=None,/,**body):
        """같은 키, 같은 내용이면 아무것도 안 한다. 같은 키에 다른 내용이면 거절한다. 번호는 새 기록에만 이어서 준다(빈 번호가 없다)."""
        x=dict(key=key,kind=kind,subject=subject,actor=actor,body=body); s.c.execute("BEGIN IMMEDIATE")
        try:
            old=s.c.execute("SELECT x FROM ev WHERE key=?",(key,)).fetchone()
            if old:
                o=json.loads(old[0]); o.pop('at')
                if o!=x: raise KeyClash(key)
            else: s.c.execute("INSERT INTO ev SELECT coalesce(max(seq),0)+1,?,?,NULL FROM ev",(key,json.dumps(dict(x,at=at or datetime.datetime.now(datetime.timezone.utc).isoformat()),ensure_ascii=False)))
            s.c.execute("COMMIT")
        except BaseException: s.c.execute("ROLLBACK"); raise
    def pending(s): return s.c.execute("SELECT count(*) FROM ev WHERE sent IS NULL").fetchone()[0]
    def refused(s): return s.c.execute("SELECT seq,key,sent FROM ev WHERE sent LIKE 'refused%' OR sent LIKE 'invalid%' OR sent LIKE 'key_clash%' OR sent LIKE 'conflict%'").fetchall()
    def flush(s,call,size=200,tries=5):
        """call(node, events) -> {seq: 'result:detail'}. 커밋된 뒤 돌아온 것만 보냄으로 적는다. 답을 잃거나 교착이면 같은 묶음을 그대로 다시 보낸다."""
        while True:
            rows=s.c.execute("SELECT seq,x FROM ev WHERE sent IS NULL ORDER BY seq LIMIT ?",(size,)).fetchall()
            for n in range(tries):
                try: res=call(s.node,[dict(json.loads(x),seq=q) for q,x in rows]); break      # 보낼 것이 없어도 부른다(살아 있다는 신호)
                except ConnectionError:
                    if n==tries-1: raise
                    time.sleep(random.random()*0.05*2**n)
            if any('seq_reused' in v for v in res.values()): raise RuntimeError('seq_reused: 로컬 장부가 번호를 되감음. 멈추고 알린다')
            for q,_ in rows: s.c.execute("UPDATE ev SET sent=? WHERE seq=?",(res[q],q))
            if len(rows)<size: return
