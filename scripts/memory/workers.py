"""Mac only. Pass a locally built, trusted BiliMusic worker binary, never a plugin package."""
import ctypes as c,os,sys,subprocess as sp,time,tempfile,json,struct,select,hashlib,pathlib
lib=c.CDLL("/usr/lib/libproc.dylib", use_errno=True)
exe=pathlib.Path(sys.argv[1]).resolve()
assert b"--bilimusic-plugin-worker" in exe.read_bytes()
version=sys.argv[2]
def sample(child):
    stats=(c.c_uint64*12)()
    assert child.poll() is None and lib.proc_pid_rusage(child.pid,0,c.byref(stats))==0
    return round(stats[9]/(1024**2),3)
def start(folder,rows):
    child=sp.Popen([str(exe),'--bilimusic-plugin-worker'],stdin=sp.PIPE,stdout=sp.PIPE,stderr=sp.DEVNULL,cwd=folder,env={})
    try:
        fixture='export function activate(){globalThis.fixture=Array.from({length:'+str(rows)+'}, (_,i)=>({id:i,title:"Test "+i,artist:"Artist "+i,album:"Album "+i,source:"test",duration:190}));return fixture.length}'
        data=json.dumps(dict(type='start',source=fixture,protocol=2,activation={})).encode()
        child.stdin.write(struct.pack('>I',len(data))+data)
        child.stdin.flush()
        assert select.select([child.stdout],[],[],5)[0]
        size=struct.unpack('>I',child.stdout.read(4))[0]
        assert size<8192
        response=json.loads(child.stdout.read(size))
        assert response.get('outcome',{}).get('Ok')==rows, response
        return child
    except:
        if child.poll() is None:child.kill()
        child.wait()
        raise
def measure(folder,rows,count):
    workers=[]
    records=[]
    try:
        for i in range(count):
            workers.append(start(folder,rows))
            time.sleep(0.1)
            records.append([sample(p) for p in workers])
        time.sleep(2)
        settled=[sample(p) for p in workers]
        return dict(rows=rows,steps=records,after2Sec=settled,totalMiB=round(sum(settled),3))
    finally:
        for p in workers:p.stdin.close()
        for p in workers:
            try:p.wait(2)
            except sp.TimeoutExpired:p.kill();p.wait()
with tempfile.TemporaryDirectory() as d:
    results=[]
    for i in range(5):
        for n in ([0,5000] if i%2==0 else [5000,0]):
            for count in [0,1,5]: results.append(measure(d,n,count))
    print(json.dumps(dict(version=version,sha256=hashlib.sha256(exe.read_bytes()).hexdigest(),results=results),indent=2))
