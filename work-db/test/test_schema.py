"""설계 시험 65개. 임시 DB에서만 돈다: test/run.sh schema"""
import json,random,subprocess,concurrent.futures as F,os,time,tempfile,sys
from db import *
from spool import Spool
R=[]
ONLY=sys.argv[1] if len(sys.argv)>1 else 'all'   # order: 순서 섞기만 / rest: 나머지만
def ok(name,cond,info=''): R.append((name,bool(cond),str(info)));print('통과' if cond else '실패','|',name,'|',info)
def sync(node,evs,db='aw',tail='',check=True): return psql(f"SELECT seq,result,coalesce(detail,'') FROM work.sync('{node}',{q(evs)});{tail}",db,check)
def ev(seq,kind,subject,actor='iyen',key=None,at='2026-12-29T00:00:00Z',**b): return dict(seq=seq,key=key or f'{kind}:{subject}:{seq}',kind=kind,subject=subject,actor=actor,at=at,body=b)
one=lambda sql,db='aw':psql(sql,db).strip()
STATE="""SELECT md5(string_agg(t,'|' ORDER BY t)) FROM (SELECT 'o'||(to_jsonb(o)-'rev')::text t FROM work.obligation o UNION ALL SELECT 'm'||to_jsonb(m)::text FROM work.message m UNION ALL SELECT 'r'||to_jsonb(r)::text FROM work.run r
 UNION ALL SELECT 'd'||to_jsonb(d)::text FROM work.decision d UNION ALL SELECT 'c'||to_jsonb(c)::text FROM work.change c UNION ALL SELECT 'v'||(to_jsonb(v)-'received')::text FROM work.verdict v UNION ALL SELECT 'e'||(to_jsonb(e)-'settled_no')::text FROM work.effect e UNION ALL SELECT 's'||(to_jsonb(s)-'rev')::text FROM work.schedule s UNION ALL SELECT 'h'||to_jsonb(h)::text FROM work.hold h UNION ALL SELECT 't'||to_jsonb(t)::text FROM work.ticket t) q"""
print(one('select version()')[:40])
# 1 같은 이벤트 두 번, 같은 키 다른 내용, 틀린 이벤트
reset(); a=[ev(1,'ob.open','ob:a',kind='deliver',title='A',holder='iyen',due_in='1 hour'),ev(2,'ob.open','ob:bad',kind='deliver',title='B',holder='없는사람'),ev(3,'ob.open','ob:c',kind='deliver',title='C',holder='dev',due_at='쓰레기'),ev(4,'ob.done','ob:a',evidence='x',terminal='끝')] if False else None
def E(seq,kind,subject,b,actor='iyen',key=None,at='2026-12-29T00:00:00Z'): return dict(seq=seq,key=key or f'{kind}:{subject}:{seq}',kind=kind,subject=subject,actor=actor,at=at,body=b)
OB=lambda t='일',h='iyen',**k:dict(kind='deliver',title=t,holder=h,due_in='1 hour',**k)
a=[E(1,'ob.open','ob:a',OB()),E(2,'ob.open','ob:bad',OB(h='없는사람')),E(3,'ob.open','ob:c',dict(OB(),due_at='쓰레기')),dict(E(4,'ob.open','ob:d',OB()),at='시각아님'),E(5,'ob.done','ob:a',dict(evidence='x',terminal='끝'))]
r1=sync('node-a',a); s1=one(STATE); r2=sync('node-a',a); s2=one(STATE)
ok('틀린 이벤트 셋이 섞여도 나머지는 반영되고, 틀린 것은 까닭과 함께 남는다',[l.split('\t')[1] for l in r1.splitlines()]==['applied','invalid','invalid','refused','applied'],r1.replace('\n',' / ')[:260])
ok('같은 묶음을 두 번 보내도 상태가 같다',s1==s2 and r2.count('duplicate')==4,r2.split())
sync('node-b',[E(1,'ob.open','ob:a',OB('다른 내용'),key=a[0]['key'])]); ok('같은 키에 다른 내용이 오면 버리지 않고 알린다',one("SELECT count(*) FROM work.problems() WHERE rule='key_clash'")=='1')
ok('번호가 이어지면 빈틈 알림이 없다',one("SELECT last_seq FROM work.node WHERE node_id='node-a'")=='5')
sync('node-a',[E(7,'ob.open','ob:g',OB())]); ok('6번이 안 오면 5분 뒤 빈틈으로 알린다',one("SELECT count(*) FROM work.problems(now()+interval '6 min') WHERE rule='record_gap'")=='1')
r=sync('node-a',[E(7,'ob.open','ob:h',OB())]); ok('로컬 장부가 번호를 되감으면 거절한다','seq_reused' in r,r.strip()[:90])
# 2 순서 뒤바뀜
def world():
    t=lambda m:f'2026-12-29T{m//60:02d}:{m%60:02d}:00Z'; o=[];w=[];j=[]
    for i in range(12):
        o+= [('ob.open',f'ob:w{i}',dict(OB(f'일{i}'),accept_by='po',then_next=[dict(kind='handoff',title='다음',holder='design',due_in='1 hour')]),'plan',t(i)),
             ('decision.asked',f'dec:{i}',dict(title='결정'),'iyen',t(i)),('ob.open',f'ob:wait{i}',dict(OB('기다림'),wait_decision=f'dec:{i}'),'iyen',t(i+1))]
        j+= [('run.started',f'run:w{i}',dict(kind='lane',ob_id=f'ob:w{i}'),'iyen',t(i+20)),('ob.done',f'ob:w{i}',dict(evidence='결과'),'iyen',t(i+40)),('run.ended',f'run:w{i}',dict(outcome='ok'),'iyen',t(i+41))]
        w+= [('message.received',f'msg:{i}',dict(recipient='iyen',sender='owner',posted_at=t(i),reply=dict(title='답',due_in='2 min')),'receiver',t(i)),('message.handed',f'msg:{i}',{},'iyen',t(i+1)),('message.closed',f'msg:{i}',dict(outcome='replied',ref='slack:x'),'iyen',t(i+2)),
             ('ob.accepted',f'ob:w{i}',dict(submission=1),'po',t(i+60)),('hold.set',f'hold:{i}',dict(resource='x',reason='y'),'iyen',t(i)),('hold.released',f'hold:{i}',dict(ref='z'),'iyen',t(i+3)),('ticket.seen',f'T-{i}',dict(state='Ready',updated_at=t(i)),'ops',t(i)),('ticket.seen',f'T-{i}',dict(state='Done',updated_at=t(i+2)),'ops',t(i+2)),('decision.answered',f'dec:{i}',dict(answer='1',ref='slack:y',revision=1),'owner',t(i+50)),
             ('effect.intended',f'eff:{i}',dict(kind='slack_post',target='x'),'iyen',t(i)),('effect.settled',f'eff:{i}',dict(result='confirmed',ref='ts'),'iyen',t(i+1)),
             ('change.seen',f'pr:{i}',dict(repo='r',head_sha='s1',ci='success',ci_sha='s1'),'ops',t(i)),('change.seen',f'pr:{i}',dict(repo='r',head_sha='s2',ci='success',ci_sha='s2'),'ops',t(i+5)),('change.verdict',f'pr:{i}',dict(head_sha='s2',gate='review',result='pass',ref='z'),'plan',t(i+6)),('change.merged',f'pr:{i}',dict(sha='m'),'ops',t(i+9))]
    return {'node-a':o,'node-c':j,'node-b':w}
W=world(); 
def play(order,db): # order: [(node,index)]
    sq={n:0 for n in W}; res=[]
    script="TRUNCATE work.event_result,work.event_key_clash,work.obligation,work.message,work.run,work.decision,work.change,work.verdict,work.effect,work.schedule,work.alert,work.hold,work.ticket; ALTER TABLE work.event DISABLE TRIGGER ALL; TRUNCATE work.event CASCADE; ALTER TABLE work.event ENABLE TRIGGER ALL; UPDATE work.node SET last_seq=0;"
    for n,i in order:
        sq[n]+=1;k,s,b,ac,at=W[n][i]; script+=f"SELECT count(*) FROM work.sync('{n}',{q([dict(seq=sq[n],key=f'{n}:{i}',kind=k,subject=s,actor=ac,at=at,body=b)])},'2026-12-29T03:00Z');\n"
    out=psql(script+STATE+";SELECT count(*) FROM work.event_result WHERE result<>'applied';",db).splitlines(); return out[-2],out[-1]
if ONLY!='rest':   # order1: 기기 사이만, order2: 완전히
    base=[(n,i) for n in W for i in range(len(W[n]))]; base.sort(key=lambda x:W[x[0]][x[1]][4]); ref=play(base,'aw'); rnd=random.Random(7)
    def inter():
        left={n:list(range(len(W[n]))) for n in W};o=[]
        while any(left.values()): n=rnd.choice([n for n in left if left[n]]); o.append((n,left[n].pop(0)))
        return o
    if ONLY!='order2': got=[play(inter(),'aw') for _ in range(40)]; ok(f'기기 사이 도착 순서를 40번 뒤섞어도(기기 안 순서는 유지) 마지막 상태가 같다(이벤트 {len(base)}개)',all(g==ref for g in got),(ref,len(set(got))))
    if ONLY!='order1': got=[play(rnd.sample(base,len(base)),'aw') for _ in range(40)]; ok('기기 안 순서까지 40번 완전히 뒤섞어도 같다',all(g==ref for g in got),len(set(got)))
if ONLY.startswith('order'): print(sum(o for _,o,_ in R),'/',len(R)); sys.exit()
# 3 동시 쓰기
reset(); sync('node-a',[E(1,'ob.open','ob:race',OB())])
def par(n,f):
    with F.ThreadPoolExecutor(n) as x: return list(x.map(f,range(n)))
r=par(24,lambda i:psql(f"SELECT work.claim('ob:race','run:{i}')",check=False)); ok('24곳이 한 일을 동시에 잡으면 하나만 된다',sum(x[0]==0 for x in r)==1,[x[2].split('ERROR:')[-1].split('until')[0].strip() for x in r if x[0]][:1])
r=par(24,lambda i:psql(f"SELECT work.lease_take('merge:x','run:{i}','iyen')",check=False)); ok('24곳이 main 병합 자리를 동시에 잡으면 하나만 된다',sum(x[0]==0 for x in r)==1)
r=par(24,lambda i:sync(('node-a','node-b','node-c')[i%3],[E(100+i,'ob.open','ob:same',OB(),key='same-key')],check=False)); ok('세 기기가 같은 키를 동시에 24번 보내도 하나만 들어간다',all(x[0]==0 for x in r) and one("SELECT count(*) FROM work.event WHERE event_key='same-key'")=='1' and sum('applied' in x[1] for x in r)==1,[x[1].split('\t')[1] if x[0]==0 else x[2][:80] for x in r][:5])
r=par(8,lambda i:psql("SELECT work.watch(now()+interval '3 hours')",check=False)); ok('감시 여덟 개가 동시에 돌아도 알림은 하나씩이다',one("SELECT coalesce(max(c),0) FROM (SELECT count(*) c FROM work.alert GROUP BY rule,subject,episode) z")=='1' and all(x[0]==0 for x in r),one('SELECT count(*) FROM work.alert'))
# 4 lease 만료와 옛 실행
reset(); sync('node-a',[E(1,'ob.open','ob:f',OB())]); e1=one("SELECT work.claim('ob:f','run:A','1 min')"); e2=one("SELECT work.claim('ob:f','run:B','5 min',clock_timestamp()+interval '2 min')")
r=sync('node-c',[E(1,'ob.done','ob:f',dict(evidence='옛 결과',terminal='끝',epoch=int(e1)))]); r2=sync('node-c',[E(2,'ob.done','ob:f',dict(evidence='새 결과',terminal='끝',epoch=int(e2)))]); ok('자리를 잃은 옛 실행의 완료는 거르고 새 실행의 완료만 받는다','stale_epoch' in r and 'applied' in r2 and one("SELECT evidence FROM work.obligation")=='새 결과',(e1,e2))
t1=one("SELECT work.lease_take('deploy:p','run:A','iyen',NULL,'1 min')"); one("SELECT work.lease_take('deploy:p','run:B','iyen',NULL,'5 min',clock_timestamp()+interval '2 min')"); ok('배포 직전 확인에서 옛 번호는 거짓이 된다','lease_lost' in one(f"SELECT work.final_check('deploy:p',{t1})"))
# 5 연결 끊김
reset(); evs=[E(i,'ob.open',f'ob:k{i}',OB()) for i in range(1,51)]
P=subprocess.Popen(['psql','-h',SOCK,'-U','postgres','-d','aw','-qAt'],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,text=True); P.stdin.write(f"SET application_name='victim';BEGIN;SELECT count(*) FROM work.sync('node-a',{q(evs)});SELECT pg_sleep(30);COMMIT;");P.stdin.close(); time.sleep(1.5)
psql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='victim'"); P.wait(); mid=one('SELECT count(*) FROM work.event'); sync('node-a',evs); sync('node-a',evs)
ok('묶음을 넣다 연결이 끊기면 하나도 안 들어가고, 다시 보내면 한 번씩만 들어간다',mid=='0' and one('SELECT count(*) FROM work.obligation')=='50',mid)
# 6 DB가 꺼진 동안 로컬 장부
d=tempfile.mkdtemp(); sp=Spool(d+'/s.db','node-b')
def call(node,events):
    c,o,e=psql(f"SELECT seq,concat_ws(':',result,detail) FROM work.sync('{node}',{q(events)})",check=False)
    if c: raise ConnectionError(e[-100:])
    return {int(l.split('\t')[0]):l.split('\t')[1] for l in o.splitlines()}
sp.write('key-b0','message.received','msg:b0','receiver',None,recipient='dev',sender='owner',posted_at='2026-12-29T00:00Z'); sp.flush(call)
pg('stop'); t=time.time()
for i in range(1,101): sp.write(f'key-b{i}','message.received',f'msg:b{i}','receiver',None,recipient='dev',sender='owner',posted_at='2026-12-29T00:00Z',reply=dict(title='답',due_in='2 min'))
w=time.time()-t
try: sp.flush(call); off=False
except ConnectionError: off=True
c=psql("SELECT work.claim('ob:k1','run:x')",check=False); n=sp.pending()
pg('start')
for _ in range(60):
    if psql('select 1',check=False)[0]==0: break
    time.sleep(.5)
sp.flush(call); sp.flush(call)
ok('DB를 실제로 끈 동안 글 100개를 계속 받고(로컬), 켜지면 모두 한 번씩 들어간다',off and n==100 and sp.pending()==0 and one("SELECT count(*) FROM work.message")=='101',f'로컬 저장 100건 {w*1000:.0f}ms, 밀린 {n}건, '+one('SELECT count(*) FROM work.message')+' '+str(off)+' '+str(sp.pending()))
ok('DB가 꺼진 동안 혼자 잡는 명령은 거절된다(잡은 척하지 않는다)',c[0]!=0)
# 7 백업에서 되살리기: 옛 백업 + 로컬 장부 다시 보내기 (반박 검토 2번의 재현을 그대로)
reset(); sp.c.execute("UPDATE ev SET sent=NULL"); sp.flush(call); one("SELECT work.lease_take('deploy:z','run:old','iyen',NULL,'60 min')"); sync('node-a',[E(1,'ob.open','ob:old',OB()),E(2,'ob.open','ob:new',OB())]); eo=one("SELECT work.claim('ob:old','run:a')")
D(f"pg_dump -Fc aw > {SOCK}/a.dump")
sp.write('done-old','ob.done','ob:old','iyen',None,evidence='ok',terminal='끝',epoch=int(eo))
for i in range(30): sp.write(f'late-{i}','ob.open',f'ob:late{i}','iyen',None,**OB())
en=one("SELECT work.claim('ob:new','run:b')"); sp.write('claimed-new','ob.claimed','ob:new','iyen',None,run='run:b',epoch=int(en),until='2026-12-30T00:00:00Z'); sp.flush(call); lt=one("SELECT work.lease_take('prod','run:old','iyen')"); W2="SELECT md5(string_agg(ob_id||state||coalesce(evidence,''),',' ORDER BY ob_id)) FROM work.obligation"; before=one(W2)
D(f"dropdb --force aw && createdb aw && pg_restore -d aw {SOCK}/a.dump")
lost=int(one("SELECT count(*) FROM work.obligation WHERE ob_id LIKE 'ob:late%'")); rs=dict(l.split('\t') for l in one("SELECT * FROM work.after_restore()").splitlines())
stop=psql("SELECT work.claim('ob:new','run:c')",check=False)[2]; early=psql("SELECT work.resume()",check=False)[2]
sp.c.execute("UPDATE ev SET sent=NULL WHERE seq>?",(int(rs['node-b']),)); half=psql("SELECT work.beat(node_id,'[]') FROM work.node;SELECT work.resume()",check=False)[2]
sp.flush(call); one(f"SELECT work.declare_tail('node-b',{sp.c.execute('SELECT max(seq) FROM ev').fetchone()[0]})"); one("SELECT work.declare_tail('node-a',2)"); one("SELECT work.declare_tail('node-c',0)"); held=one("SELECT claimed_run||epoch FROM work.obligation WHERE ob_id='ob:new'"); one("SELECT work.resume()")
ok('옛 백업에서 되살린 뒤 로컬 장부가 그 뒤를 다시 보내면 상태가 돌아온다(백업 때 잡고 있던 일의 완료 포함)',lost==0 and one(W2)==before,f'되살린 직후 {lost}건, 다시 보낸 뒤 30건')
ok('모든 기기가 다시 보낼 때까지 명령이 막힌다','restoring' in stop and 'nodes_not_resent' in early and 'nodes_not_resent' in half,'빈 심박만으로는 안 열림')
ok('백업 뒤에 잡은 일도 로컬 장부에서 되돌아온다',held=='run:b'+en)
ec=one("SELECT work.claim('ob:new','run:c','15 min',clock_timestamp()+interval '1 hour')"); ln=one("SELECT work.lease_take('prod','run:new','dev')"); r=sync('node-c',[E(1,'ob.done','ob:new',dict(evidence='옛 결과',terminal='끝',epoch=int(en)))])
ok('백업에 없던 옛 번호도 새 번호와 겹치지 않는다',int(ec)>int(en) and int(ln)>int(lt) and 'stale_epoch' in r and 'lease_lost' in one(f"SELECT work.final_check('prod',{lt})") and one(f"SELECT work.final_check('prod',{ln})")=='{}')
# 8 권한과 이름
reset(); psql("DROP ROLE IF EXISTS t_mac; DROP ROLE IF EXISTS t_ora; CREATE ROLE t_mac LOGIN IN ROLE work_node; CREATE ROLE t_ora LOGIN IN ROLE work_node; UPDATE work.node SET db_role='t_mac' WHERE node_id='node-a'; UPDATE work.node SET db_role='t_ora' WHERE node_id='node-b'; DELETE FROM work.node_actor; INSERT INTO work.node_actor VALUES ('node-a','iyen'),('node-a','owner'),('node-a','receiver'),('node-b','po'),('node-b','plan'),('node-b','dev'),('node-b','receiver')")
u=lambda s,w='t_mac':psql(s,check=False,user=w); us=lambda n,e,w:u(f"SELECT concat_ws(':',result,detail) FROM work.sync('{n}',{q(e)})",w)
ok('기기 역할은 표를 직접 못 고치고, 이벤트 본문도 못 읽는다',all(u(s)[0]!=0 for s in ["UPDATE work.obligation SET holder='po'","DELETE FROM work.event","SELECT body FROM work.event","INSERT INTO work.alert(rule,subject,episode,notify,message,raised_at) VALUES('a','b','c','iyen','x',now())"]))
ok('기록은 관리자도 고치거나 지울 수 없다',all('append_only' in psql(s,check=False)[2] for s in ["UPDATE work.event SET kind='x'","DELETE FROM work.event","TRUNCATE work.event CASCADE"]) if sync('node-a',[E(1,'ob.open','ob:x',dict(OB(),accept_by='po'))]) else False)
us('node-a',[E(2,'ob.done','ob:x',dict(evidence='v',terminal='끝'))],'t_mac'); a=us('node-a',[E(3,'ob.accepted','ob:x',dict(submission=1),actor='po')],'t_mac')[1]; b=us('node-b',[E(1,'decision.answered','dec:x',dict(answer='1',ref='z'),actor='owner')],'t_ora')[1]
ok('a 기기가 PO 이름으로 받거나, 봇 기기가 정할 사람 이름으로 답할 수 없다','actor_not_allowed' in a and 'actor_not_allowed' in b and one("SELECT state FROM work.obligation")=='claimed_done',(a.strip(),b.strip()))
ok('다른 기기 이름으로는 못 쓰고, 역할을 정하지 않은 기기도 못 쓴다','node_mismatch' in u("SELECT * FROM work.sync('node-b','[]')")[2] and 'node_mismatch' in u("SELECT * FROM work.sync('node-c','[]')")[2])
t=u("SELECT work.lease_take('r:x','run:1','iyen')")[1].strip()
ok('실행 이름 없이, 시각을 속여, 남의 번호로 자리를 다룰 수 없다','run_and_ttl' in u("SELECT work.lease_take('r:x',NULL,'iyen')")[2] and 'busy' in u("SELECT work.lease_take('r:x','run:2','iyen',NULL,'1 min',now()+interval '1 day')",'t_ora')[2] and u(f"SELECT work.lease_release('r:x',{t})",'t_ora')[1].strip()=='f' and 'lease_lost' in u(f"SELECT work.final_check('r:x',{t})",'t_ora')[1] and u(f"SELECT work.final_check('r:x',{t})")[1].strip()=='{}')
ok('옛 사진으로 읽는 트랜잭션에서는 명령이 거절된다','read_committed' in psql(f"BEGIN ISOLATION LEVEL REPEATABLE READ;SELECT work.final_check('r:x',{t})",check=False)[2])
r=sync('node-a',[E(4,'ob.open','ob:raw',dict(OB(),raw='본문')),E(5,'ob.open','ob:long',dict(OB(),title='가'*301)),{k:v for k,v in E(6,'ob.open','ob:noat',OB()).items() if k!='at'}])
ok('정해 두지 않은 칸, 긴 글, 시각 없는 기록은 거절하고 내용을 남기지 않는다',r.count('refused')==3 and one("SELECT count(*) FROM work.event WHERE body::text LIKE '%본문%' OR length(body::text)>400")=='0')
# 9 엇갈린 커밋 (두 연결)
class S:
    def __init__(s): s.p=subprocess.Popen(['psql','-h',SOCK,'-U','postgres','-d','aw','-qAtX'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
    def go(s,sql,wait=True):
        s.p.stdin.write(sql+"\n\\echo __END__\n"); s.p.stdin.flush()
        return s.read() if wait else None
    def read(s):
        o=[]
        for l in s.p.stdout:
            if l.strip()=='__END__': return ''.join(o)
            o.append(l)
sy=lambda n,evs:f"SELECT result,detail FROM work.sync('{n}',{q(evs)});"
reset(); sync('node-a',[E(1,'ob.open','ob:parent',OB())]); A,B=S(),S(); A.go("BEGIN;"+sy('node-a',[E(2,'ob.open','ob:wait',dict(OB(),wait_ob='ob:parent'))])); B.go(sy('node-b',[E(1,'ob.done','ob:parent',dict(evidence='x',terminal='끝'))]),False); time.sleep(.5); A.go("COMMIT;"); B.read()
ok('한쪽이 앞일을 끝내는 순간 다른 쪽이 그 일을 기다리는 일을 열어도 기다림이 풀린다',one("SELECT wait_ob IS NULL FROM work.obligation WHERE ob_id='ob:wait'")=='t')
reset(); A.go("\\c aw"); B.go("\\c aw"); A.go("BEGIN;"+sy('node-a',[E(1,'ob.done','ob:first',dict(evidence='x',terminal='끝'))])); B.go(sy('node-b',[E(1,'ob.open','ob:first',OB())]),False); time.sleep(.4); A.go("COMMIT;"); B.read(); one("SELECT work.watch()")
ok('완료와 시작이 엇갈려 커밋돼도 다음 감시에서 맞춰진다',one("SELECT state FROM work.obligation")=='done' and one("SELECT count(*) FROM work.event_result WHERE result='parked'")=='0')
# 10 반박 검토의 나머지 재현
reset(); r=sync('node-a',[E(1,'ob.open','ob:e',OB()),E(2,'ob.open','ob:p',OB()),E(3,'ob.done','ob:p',dict(evidence='ok',next=[dict(ob_id='ob:e',kind='review',holder='po',title='검수',due_in='1 hour')]))]); ok('다음 일의 키가 겹치면 앞일의 완료까지 되돌린다','next_key_taken' in r and one("SELECT state FROM work.obligation WHERE ob_id='ob:p'")=='open')
r=sync('node-a',[E(4,'ob.open','ob:s',dict(OB(),accept_by='po')),E(5,'ob.done','ob:s',dict(evidence='v1',next=[dict(kind='deploy',title='v1 배포',holder='dev',due_in='1 hour')])),E(6,'ob.rejected','ob:s',dict(submission=1,why='고쳐 주세요'),actor='po'),E(7,'ob.accepted','ob:s',dict(submission=1),actor='po')]); ep=one("SELECT epoch FROM work.obligation WHERE ob_id='ob:s'"); sync('node-a',[E(8,'ob.done','ob:s',dict(evidence='v2',terminal='끝',epoch=int(ep))),E(9,'ob.accepted','ob:s',dict(submission=2),actor='po')])
ok('돌려보낸 제출의 다음 일은 버리고, 늦게 온 옛 받기는 새 제출을 통과시키지 않는다',one("SELECT count(*) FROM work.obligation WHERE title='v1 배포'")=='0' and one("SELECT state FROM work.obligation WHERE ob_id='ob:s'")=='done','conflict' in r)
r=sync('node-a',[E(10,'message.received','msg:c',dict(recipient='iyen',sender='owner',posted_at='2026-12-29T00:00Z',reply=dict(title='답',due_in='2 min'))),E(11,'message.closed','msg:c',dict(outcome='carried')),E(12,'message.closed','msg:c',dict(outcome='no_reply')),E(13,'ob.change','ob:zz',dict(holder='없는이',why='x',base_rev=1)),E(14,'ob.open','ob:zz',OB())]); ok('이어 갈 일 없이 넘김으로 닫거나 까닭 없이 닫을 수 없다','carry_required' in r and 'reason_required' in r); ok('틀린 보류 이벤트가 올바른 시작을 되돌리지 않는다',r.strip().endswith('applied') and one("SELECT count(*) FROM work.obligation WHERE ob_id='ob:zz'")=='1')
sync('node-a',[E(20-5,'hold.set','hold:A',dict(resource='x',reason='1')),E(16,'hold.released','hold:A',dict(ref='ok'))]); r=sync('node-a',[E(17,'hold.set','hold:A',dict(resource='x',reason='2'))]); ok('풀린 막음의 번호를 다시 쓰면 조용히 사라지지 않고 거절된다','hold_id_used' in r)
sync('node-a',[E(18,'change.seen','pr:x',dict(repo='r',ci='success',ci_sha='old',head_sha='new'),actor='ops',at='2026-12-29T00:00:01Z'),E(19,'change.verdict','pr:x',dict(gate='review',result='pass',ref='x',head_sha='new')),E(20,'change.verdict','pr:x',dict(gate='review',result='fail',ref='y',head_sha='new'))]); b=one("SELECT work.merge_blockers('pr:x','new')||work.merge_blockers('pr:x',NULL)")
ok('다른 커밋의 CI, 같은 시각에 엇갈린 판정, SHA 없는 병합을 막는다',all(z in b for z in('다른 커밋','missing:review','head_moved')))
lt=one("SELECT work.lease_take('merge:r','run:m','iyen')"); ld=one("SELECT work.lease_take('deploy:p','run:m','iyen')"); sync('node-a',[E(21,'hold.set','hold:pr',dict(resource='pr:x',reason='PR 막음'))]); ok('자리를 잡은 뒤 걸린 PR 막음과 병합 안 된 커밋의 배포도 마지막 확인에서 막는다','PR 막음' in one(f"SELECT work.final_check('merge:r',{lt},'pr:x','new')") and 'sha_not_merged' in one(f"SELECT work.final_check('deploy:p',{ld},NULL,'zzz')"))
reset(); sync('node-a',[E(1,'effect.intended','eff:x',dict(kind='slack_post',target='C'),actor='receiver')]); n=one("SELECT work.watch()"); ok('알림 받을 이가 프로그램이어도 감시가 멈추지 않는다',int(n)>=1 and one("SELECT notify FROM work.alert WHERE rule='effect_unknown'")=='iyen')
r=par(6,lambda i:psql(f"SELECT alert_id FROM work.alert_take('w{i}')",check=False)); al=[l for x in r for l in x[1].split()]; ok('감시 여섯 곳이 동시에 가져가도 알림 하나는 한 곳만 보낸다',len(al)==len(set(al)) and len(al)==int(n),(n,len(al)))
psql("SELECT work.sync('node-a','[]')"); sync('node-a',[E(2,'run.started','run:h',dict(kind='lane')),E(3,'run.started','run:svc',dict(kind='service',service='recv')),E(4,'run.ended','run:svc',dict(outcome='failed'))]); one("""SELECT work.beat('node-a','[{"run":"run:h","seen_at":"now"}]')""")
P="SELECT string_agg(rule||' '||subject,', ') FROM work.problems()"; p1=one(P); ok('첫 결과가 나오기 전의 멈춤, 꺼진 채인 서비스, 한 번도 접속하지 않은 기기를 알린다',all(z in p1+one("SELECT string_agg(rule||' '||subject,',') FROM work.problems(now()+interval '4 min')") for z in('run_no_progress run:h','service_down recv','node_silent node-b')),p1[:120])
psql("SELECT work.sync('node-a','[]')"); a=one("SET timezone='UTC';SELECT work.watch()"); b=one("SET timezone='Asia/Seoul';SELECT work.watch()"); ok('시간대가 다른 두 감시가 같은 멈춤을 두 번 만들지 않는다',one("SELECT max(c) FROM (SELECT count(*) c FROM work.alert GROUP BY rule,subject) z")=='1')
r=sync('node-a',[E(5,'ob.open','ob:inf',dict(OB(),due_at='infinity')),E(6,'ob.open','ob:nodue',dict(kind='deliver',title='x',holder='iyen')),E(7,'ob.open','ob:self',dict(OB(),wait_ob='ob:self')),E(8,'ob.open','ob:ghost',dict(OB(),wait_decision='dec:없음'))]); ok('끝없는 기한, 기한 없음, 자기를 기다림은 거절하고, 없는 것을 기다리면 알린다',r.count('invalid')==2 and 'not_finite' in r and one("SELECT count(*) FROM work.problems() WHERE rule='wait_missing'")=='1')
sp2=Spool(tempfile.mkdtemp()+'/s.db','node-c'); from spool import KeyClash
sp2.write('aaa','ob.open','ob:1','iyen',None,holder='iyen'); sp2.write('aaa','ob.open','ob:1','iyen',None,holder='iyen')
try: sp2.write('aaa','ob.open','ob:1','iyen',None,holder='dev'); kc=False
except KeyClash: kc=True
sp2.write('bbb','ob.open','ob:2','iyen',None,holder='po'); ok('로컬 장부는 같은 키를 다시 적어도 빈 번호가 없고, 내용이 다르면 거절한다',kc and [x[0] for x in sp2.c.execute('SELECT seq FROM ev ORDER BY 1')]==[1,2])
reset(); sync('node-b',[E(1,'message.received','msg:1#dev',dict(recipient='dev',sender='iyen',posted_at='2026-12-29T00:00Z',reply=dict(title='멘션',due_in='30 min')))]); sync('node-a',[E(1,'ob.open','ob:reply:msg:1#dev',dict(kind='handoff',title='고칠 일',holder='dev',due_in='2 hours',from_sender=True,then_next=[dict(kind='review',title='리뷰',holder='plan',due_in='1 hour')]))]); ok('부른 쪽과 받은 쪽이 같은 글을 적어도 일은 하나다',one("SELECT count(*)||title FROM work.obligation GROUP BY title")=='1고칠 일')
sync('node-a',[E(2,'ob.open','ob:z',OB())]); r=sync('node-a',[E(3,'ob.open','ob:z',OB('다른 일'))]); ok('어긋난 기록은 까닭을 적어야 닫히고, 닫으면 알림이 풀린다',one("SELECT work.resolve_record('ob.open:ob:z:3','두 번 연 것')")=='t' and one("SELECT count(*) FROM work.problems() WHERE rule LIKE 'record_%'")=='0')
reset(); r=sync('node-a',[E(1,'ob.open','ob:n',OB()),E(2,'ob.done','ob:n',dict(evidence='x')),E(3,'ob.done','ob:n',dict(terminal='끝')),E(4,'ob.open','ob:p',dict(OB(),accept_by='po')),E(5,'ob.done','ob:p',dict(evidence='했음',terminal='끝')),E(6,'ob.accepted','ob:p',dict(submission=1),actor='dev')])
ok('다음 담당도 끝난 까닭도 없으면 못 닫고, 근거 없이도 못 닫고, 정해진 사람만 받는다',all(x in r for x in('next_required','evidence_required','not_acceptor')) and one("SELECT state FROM work.obligation WHERE ob_id='ob:p'")=='claimed_done')
# 11 2차 반박 검토의 재현
reset(); r=sync('node-a',[E(1,'decision.asked','dec:x',dict(title='Q')),E(2,'decision.answered','dec:x',{},actor='owner'),E(3,'ob.open','ob:p',dict(OB(),accept_by='po')),E(4,'ob.done','ob:p',dict(evidence='v',terminal='끝')),E(5,'ob.accepted','ob:p',dict(submission=None),actor='po'),E(6,'ob.change','ob:p',dict(base_rev=2,why='잠깐',wait_ob='ob:hold')),E(7,'ob.accepted','ob:p',dict(submission=1),actor='po')])
ok('빈 답, 빈 제출 번호, 검수 중에 걸린 기다림을 지나치지 않는다','answer_and_ref_required' in r and 'submission_required' in r and one("SELECT state FROM work.obligation")=='claimed_done')
reset(); T=lambda h:f'2026-12-29T{h:02d}:00:00Z'; r=sync('node-a',[E(1,'change.seen','pr:x',dict(repo='r',head_sha='s',ci='success',ci_sha='s'),actor='ops',at=T(3)),E(2,'change.seen','pr:x',dict(repo='r',head_sha='old',ci='success',ci_sha='old'),actor='ops',at=T(1)),E(3,'change.seen','pr:x',dict(repo='r',head_sha='s',ci='success',required=['x']),actor='ops'),E(4,'change.merged','pr:x',dict(sha='aaa'),actor='dev'),E(5,'change.merged','pr:x',dict(sha='aaa'),actor='ops'),E(6,'change.merged','pr:x',dict(sha='bbb'),actor='ops'),E(7,'change.seen','pr:o',dict(repo='other',head_sha='s',ci='success',ci_sha='s'),actor='ops')])
ld=one("SELECT work.lease_take('deploy:app-prod','run:a','iyen')"); lp=one("SELECT work.lease_take('deploy:p','run:a','iyen')")
ok('다른 저장소의 커밋 배포, 봇이 적은 병합, 병합 커밋 바꿔 적기, 필수 검사 목록 바꾸기를 막는다','sha_not_merged_in_this_repo' in one(f"SELECT work.final_check('deploy:app-prod',{ld},NULL,'aaa')") and one(f"SELECT work.final_check('deploy:p',{lp},NULL,'aaa')")=='{}' and all(z in r for z in('not_allowed','merged_with_other_sha','unknown_field')) and one("SELECT head_sha FROM work.change WHERE change_id='pr:x'")=='s' and 'no_policy' in one("SELECT work.merge_blockers('pr:o','s')"))
reset(); sync('node-a',[E(1,'ob.open','ob:q',OB()),E(2,'run.started','run:x',dict(kind='lane',ob_id='ob:q'),at='2026-12-01T00:00:00Z')]); tk=one("SELECT work.claim('ob:q','run:x')"); sync('node-a',[E(3,'run.ended','run:x',dict(outcome='failed'),at='2026-12-01T01:00:00Z')]); one("SELECT work.heal()"); r=sync('node-a',[E(4,'ob.done','ob:q',dict(evidence='s',terminal='끝',epoch=int(tk)))]); ok('끝난 실행의 번호는 5분 뒤 무효가 된다','stale_epoch' in r)
reset(); N=300; ev_=[E(i,'ob.done',f'ob:c{i}',dict(evidence='x',next=[dict(ob_id=f'ob:c{i+1}',kind='deliver',title='X',holder='iyen',due_in='1 hour')])) for i in range(1,N+1)]; sync('node-a',ev_+[E(N+1,'ob.open','ob:c1',OB())]); [one("SELECT work.heal()") for _ in range(2)]; ok('이어진 일 300개가 거꾸로 도착해도 넘치지 않고 모두 풀린다',one("SELECT count(*) FROM work.obligation WHERE state='done'")=='300',one("SELECT count(*) FROM work.obligation WHERE state='done'"))
reset(); sync('node-b',[E(i,'ob.progress',f'ob:a{i}',{}) for i in range(1,701)]); sync('node-a',[E(1,'ob.open','ob:z',dict(OB(),wait_ob='ob:p')),E(2,'ob.done','ob:z',dict(evidence='x',terminal='끝')),E(3,'ob.open','ob:p',OB()),E(4,'ob.done','ob:p',dict(evidence='x',terminal='끝'))]); ok('풀리지 않는 보류 700건이 뒤의 완료를 가리지 않는다',one("SELECT state FROM work.obligation WHERE ob_id='ob:z'")=='done')
reset(); sync('node-a',[E(1,'ob.open','ob:r',dict(OB(),wait_ob='ob:m')),E(2,'ob.done','ob:r',dict(evidence='x',terminal='끝'))]); A,B=S(),S(); A.go("BEGIN;"+sy('node-a',[E(3,'ob.change','ob:r',dict(why='ok',base_rev=1,wait_ob=None))])); B.go("SELECT work.heal();",False); time.sleep(.4); A.go("COMMIT;"); B.read(); ok('같은 보류를 두 곳이 동시에 다시 넣어도 성공이 충돌로 바뀌지 않는다',one("SELECT string_agg(DISTINCT result,',') FROM work.event_result")=='applied' and one("SELECT state FROM work.obligation")=='done')
reset(); now_=lambda m:f"(now()-interval '{m} min')"; sync('node-a',[E(i,'message.received',f'msg:{i}',dict(recipient='iyen',sender='owner',posted_at='2026-12-29T00:00Z')) for i in (1,2)]); psql("SELECT work.sync(node_id,'[]') FROM work.node"); one("SELECT work.watch()"); a=one("SELECT alert_id FROM work.alert_take('a') WHERE rule='not_handed'"); sync('node-a',[E(3,'message.handed','msg:1',{})]); one("SELECT work.watch()"); c1=one("SELECT count(*) FROM work.alert WHERE rule='not_handed'"); sync('node-a',[E(4,'message.handed','msg:2',{})]); one("SELECT work.watch()")
ok('줄이 줄었다고 새 알림을 만들지 않고, 풀린 뒤의 발송은 늦음으로 적는다',c1=='1' and one(f"SELECT work.alert_sent({a},'a','ts')")=='late' and one(f"SELECT work.alert_sent({a},'a','')")=='refused',c1)
reset(); r=sync('node-a',[E(1,'decision.asked','dec:q',dict(title='Q')),E(2,'decision.answered','dec:q',dict(answer='a',ref='a'),actor='owner'),E(3,'decision.answered','dec:q',dict(answer='b',ref='b',revision=2),actor='owner'),E(4,'decision.applied','dec:q',dict(ref='v1',revision=1)),E(5,'ob.open','ob:deep',dict(OB(),then_next=[dict(then_next=[dict(raw='private')])])),E(6,'ob.open','ob:l',dict(OB(),wait_ob='ob:m')),E(7,'ob.open','ob:m',dict(OB(),wait_ob='ob:l'))])
ok('이전 답의 적용 기록이 새 답을 덮지 않고, 깊은 칸의 본문을 거절하고, 서로 기다리는 고리를 알린다','stale_revision' in r and 'unknown_field_in_child' in r and one("SELECT count(*) FROM work.problems() WHERE rule='decision_unapplied'")=='1' and one("SELECT count(*) FROM work.problems() WHERE rule='wait_cycle'")=='2')
reset(); one("DROP ROLE IF EXISTS t_mac; CREATE ROLE t_mac LOGIN IN ROLE work_node"); ok('일반 기기는 어긋난 기록을 닫거나 되살리기 명령을 부를 수 없다',all('permission denied' in psql(z,check=False,user='t_mac')[2] for z in("SELECT work.resolve_record('a','b')","SELECT work.resume()","SELECT work.after_restore()","SELECT work.heal()","INSERT INTO work.repo_policy VALUES('z','{a}')")))
# 12 3차 반박 검토의 재현
reset(); r=sync('node-a',[E(1,'ob.open','ob:late',dict(OB(),due_in='-1 hour')),E(2,'ticket.seen','T',dict(state='Ready',updated_at='-infinity'),actor='ops'),E(3,'ob.open','ob:bad2',dict(kind='deliver',title='x',holder='iyen'))]); r2=sync('node-a',[E(3,'ob.open','ob:bad2',dict(kind='deliver',title='x',holder='iyen'))]); n=int(one("SELECT work.watch()")); ok('끝없는 시각 하나가 감시를 멈추지 않고, 거절된 것을 다시 보내면 까닭을 다시 준다','not_finite' in r and n>=2 and 'duplicate\tinvalid:due_required' in r2)
reset(); r=sync('node-a',[E(1,'change.seen','pr:z',dict(repo='r',head_sha='h',ci='failure',ci_sha='h'),actor='ops'),E(2,'change.verdict','pr:z',dict(head_sha='h',gate='review',result='pass',ref='x'))]); sync('node-b',[E(1,'change.seen','pr:z',dict(repo='r',head_sha='h',ci='success',ci_sha='h'),actor='ops')]); a=one("SELECT work.merge_blockers('pr:z','h')"); sync('node-b',[E(2,'change.seen','pr:z',dict(repo='r',head_sha='h',ci='success',ci_sha='h'),actor='ops',at='2026-12-29T00:05:00Z')]); ok('같은 시각에 엇갈린 CI 관측이면 다음 관측까지 병합을 막는다',a!='{}' and one("SELECT work.merge_blockers('pr:z','h')")=='{}',a)
reset(); sync('node-a',[E(1,'ob.open','ob:t',OB())]); one("SELECT work.lease_take('x','run:0','iyen')");
D(f"pg_dump -Fc aw > {SOCK}/b.dump"); n_=__import__('datetime').datetime.now(__import__('datetime').timezone.utc).isoformat(); h=[E(2,'ob.change','ob:t',dict(holder='po',base_rev=1,why='옮김'),at=n_)]; sync('node-a',h); tk=int(one("SELECT work.claim('ob:t','run:new')")); h+=[E(3,'ob.claimed','ob:t',dict(run='run:new',epoch=tk,until='2027-01-01T00:00:00Z'))]; sync('node-a',h[1:]); one("SELECT work.watch(now()+interval '3 days')")
D(f"dropdb --force aw && createdb aw && pg_restore -d aw {SOCK}/b.dump"); one("SELECT count(*) FROM work.after_restore()"); one("SELECT work.watch(now()+interval '3 days')"); q0=one("SELECT count(*) FROM work.alert_take('w')"); sync('node-a',h); r=sync('node-a',[E(4,'ob.done','ob:t',dict(evidence='ok',terminal='끝',epoch=tk),actor='po')]); ok('담당을 바꾼 뒤 잡은 일도 되살린 뒤 정상 완료되고, 되살리는 동안에는 알림을 보내지 않는다','applied' in r and q0=='0',(r.strip(),q0))
reset(); T=lambda h,m=0:f'2026-12-29T{h:02d}:{m:02d}:00Z'; sync('node-a',[E(1,'decision.asked','dec:q',dict(title='Q'),at=T(1)),E(2,'decision.answered','dec:q',dict(answer='a',ref='a'),actor='owner',at=T(2)),E(3,'decision.answered','dec:q',dict(answer='b',ref='b',revision=2),actor='owner',at=T(4)),E(4,'ob.open','ob:old',dict(OB(),decision_id='dec:q'),at=T(3))]); a=one("SELECT count(*) FROM work.problems() WHERE rule='decision_unapplied'"); sync('node-a',[E(5,'schedule.set','sch:y',dict(title='old',holder='dev',next_due_at=T(1)),at=T(0)),E(6,'schedule.set','sch:y',dict(title='new',holder='dev',next_due_at=T(9)),at=T(5)),E(7,'schedule.ok','sch:y',{},at=T(1))]); ok('늦게 온 옛 후속 일이나 옛 예약의 성공이 새 것의 감시를 끄지 않는다',a=='1' and one("SELECT disabled_at IS NULL FROM work.schedule")=='t')
# 13 기다림과 이어받기 (IYEN-352, IYEN-354)
PR=lambda rule,at,cols="subject||'|'||notify||'|'||message":one(f"SELECT {cols} FROM work.problems('{at}') WHERE rule='{rule}' ORDER BY subject").splitlines()
reset(); sync('node-a',[E(1,'decision.asked','dec:w',dict(title='고를 것')),E(2,'decision.asked','dec:z',dict(title='다른 것'))]+[E(i,'ob.open',f'ob:w{i}',dict(OB(f'막힌 일{i}'),wait_decision='dec:w')) for i in (3,4,5)]+[E(6,'ob.open','ob:z',dict(OB(),wait_decision='dec:z',due_in='9 days'))])
a=PR('wait_overdue','2026-12-30T00:59:00Z'); b=PR('wait_overdue','2026-12-31T01:00:00Z')
ok('답을 기다리다 기한을 이틀 넘긴 일 3건은 질문 하나에 알림 하나로 이연이에게 가고, 기한 전이면 울리지 않는다',a==[] and len(b)==1 and b[0].startswith('dec:w|iyen|') and '3건' in b[0],(a,b))
one("SELECT work.watch('2026-12-31T01:00Z')"); sync('node-a',[E(7,'ob.cancelled','ob:w3',dict(why='그만'))]); one("SELECT work.watch('2027-01-03T01:00Z')"); c=one("SELECT count(*)||'/'||count(cleared_at) FROM work.alert WHERE rule='wait_overdue'")
sync('node-a',[E(8,'decision.answered','dec:w',dict(answer='가',ref='r'),actor='owner')]); ok('막힌 일이 줄거나 날이 지나도 같은 질문으로 다시 알리지 않고, 답이 오면 풀린다',c=='1/0' and PR('wait_overdue','2027-01-03T01:00:00Z')==[],c)
reset(); T=lambda m:f'2026-12-29T00:{m:02d}:00Z'
sync('node-a',[x for i,k in enumerate(('none','run','holder','before','due','killed')) for x in (E(3*i+1,'ob.open',f'ob:{k}',OB(k,h='dev')),E(3*i+2,'run.started',f'run:{k}',dict(kind='lane',ob_id=f'ob:{k}'),actor='dev',at=T(1)),E(3*i+3,'run.ended',f'run:{k}',dict(outcome='killed' if k=='killed' else 'handed'),actor='dev',at=T(10)))])
sync('node-b',[E(1,'run.started','run:next',dict(kind='lane',ob_id='ob:run'),actor='dev',at=T(19)),E(2,'ob.change','ob:holder',dict(base_rev=1,holder='po',why='넘김'),at=T(19)),E(3,'ob.change','ob:before',dict(base_rev=1,holder='po',why='넘김'),at=T(5)),E(4,'ob.change','ob:due',dict(base_rev=1,due_at=T(59),why='기한만'),at=T(12)),E(5,'ob.change','ob:none',dict(base_rev=9,holder='po',why='반영 안 됨'),at=T(12))])
a=PR('run_handed_open',T(20),'subject'); b=PR('run_handed_open','2026-12-29T00:20:01Z',"subject||'|'||notify"); k=PR('run_ended_open',T(20),'subject')
ok('handed로 끝난 뒤 10분 동안 새 실행도 담당 변경도 없으면 알린다(기한만 바꾼 것, 끝나기 전의 변경, 반영 안 된 변경은 이어받은 것이 아니다)',a==[] and b==['run:before|iyen','run:due|iyen','run:none|iyen'] and k==['run:killed'],(a,b,k))
# 뒷일 규칙(README 7절): 성공해야 하는 뒷일은 then_next, 승인 전 금지는 hold
claim=lambda o:psql(f"SELECT work.claim('{o}','run:t')",check=False)
reset(); nx=dict(ob_id='ob:next',kind='deploy',title='배포',holder='dev',due_in='1 hour')
sync('node-a',[E(1,'ob.open','ob:first',dict(OB(),then_next=[nx])),E(2,'ob.cancelled','ob:first',dict(why='그만'))]); a=claim('ob:next'); one("SELECT work.heal()"); n=one("SELECT count(*) FROM work.obligation WHERE ob_id='ob:next'")
sync('node-a',[E(3,'ob.open','ob:first2',dict(OB(),then_next=[nx])),E(4,'ob.done','ob:first2',dict(evidence='x'))]); b=claim('ob:next')
ok('then_next로 연 뒷일은 앞일이 취소되면 생기지 않아 잡을 수 없고, 성공하면 열려 잡힌다','not_found' in a[2] and n=='0' and b[0]==0,(a[2].strip(),b[2].strip()))
reset(); sync('node-a',[E(1,'decision.asked','dec:h',dict(title='배포할까요')),E(2,'hold.set','hold:ob',dict(resource='ob:after',reason='승인 전 금지',decision_id='dec:h')),E(3,'hold.set','hold:res',dict(resource='deploy:p',reason='승인 전 금지',decision_id='dec:h')),E(4,'ob.open','ob:after',dict(OB(),wait_decision='dec:h')),E(5,'ob.open','ob:free',dict(OB(),wait_decision='dec:h')),E(6,'decision.withdrawn','dec:h',dict(why='거둠'))]); one("SELECT work.heal()")
w=one("SELECT count(*) FROM work.obligation WHERE wait_decision IS NOT NULL"); a=claim('ob:after'); l=psql("SELECT work.lease_take('deploy:p','run:t','dev')",check=False); f=claim('ob:free')
sync('node-a',[E(7,'hold.released','hold:ob',dict(ref='승인 글')),E(8,'hold.released','hold:res',dict(ref='승인 글'))]); b=claim('ob:after')
ok('hold로 막은 뒷일은 질문을 거둬 기다림이 풀려도 잡히지 않고, 막음을 풀어야 잡힌다',w=='0' and 'held: 승인 전 금지' in a[2] and 'held: 승인 전 금지' in l[2] and f[0]==0 and b[0]==0,(w,a[2].strip(),l[2].strip()))
reset(); sync('node-a',[E(1,'decision.asked','dec:v',dict(title='Q'))]+[E(i,'ob.open',f'ob:v{i}',dict(OB(),wait_decision='dec:v')) for i in (2,3,4,5)]+[E(6,'ob.cancelled','ob:v5',dict(why='그만'))]); ok('v_decisions.blocks는 취소된 일을 빼고 열린 일만 센다',one("SELECT blocks FROM work.v_decisions")=='3',one("SELECT blocks FROM work.v_decisions"))
print(sum(o for _,o,_ in R),'/',len(R)); sys.exit(any(not o for _,o,_ in R))
