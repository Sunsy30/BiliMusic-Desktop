"""Automated preflight, plus actual second launches. Dock/tray hardware input checked separately."""
from mac import Run, clock
import subprocess, sys
with Run(sys.argv[1],sys.argv[2]) as r:
    r.until(lambda:r.ask('status')==[0,0,0])
    for i in range(50):
        start=clock()
        if i in (0,25,49):
            subprocess.run([sys.argv[1]],check=True,timeout=5,stdin=subprocess.DEVNULL)
        else:
            r.ask('open')
        r.until(lambda:r.ask('status')==[1,i+1,1])
        r.until(lambda:r.ask('ready'))
        r.sample('restore',iteration=i,ms=round(1000*(clock()-start),2))
        if i in (0,49):
            r.wait('visible',5)
        if i==0:
            r.ask('multi')
            r.until(lambda:r.ask('status')[0]==4 and r.ask('ready'))
            r.wait('multiple',5)
            r.ask('single')
            r.wait('single',5)
        r.ask('drop')
        r.until(lambda:r.ask('status')[0]==0)
        r.sample('removed',iteration=i)
        if i in (0,49):r.wait('empty',5)
        r.until(lambda:r.ask('status')[-1]==0)
    r.p.stdin.close()
    assert r.p.wait(6)==0
