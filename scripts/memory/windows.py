"""S2. Each invocation owns a fresh process. Never point this at a user's build."""
from mac import Run, clock
import sys

lyrics='floating-lyrics'
button=lyrics+'-unlock'
tray='tray-player'
exe,path,cycles,wait=sys.argv[1:]
with Run(exe,path) as r:
    r.home()
    r.wait('cold',5)
    def rendered(label,selector):
        return r.js(f'!!document.querySelector("{selector}")',label)
    def lock(value):
        r.js('window.lockResult=0;window.__TAURI_INTERNALS__.invoke("floating_lyrics_configure",{locked:'+str(value).lower()+'}).then(()=>window.lockResult=1,()=>window.lockResult=-1);0')
        r.until(lambda:r.js('window.lockResult')==1)
        r.until(lambda:r.ask('status')['windows'][lyrics][1]==value)
    for i in range(int(cycles)):
        for kind in ('first','warm'):
            start=clock()
            assert r.ask('panel')
            r.until(lambda:rendered(tray,'.tray-player-actions button') and r.ask('status')['windows'][tray][0],delay=.005)
            r.sample(kind,cycle=i,ms=round(1000*(clock()-start),2))
            assert r.ask('dismiss')
        assert r.ask('on')
        r.until(lambda:rendered(lyrics,'.floating-lyrics-window'))
        r.sample('lyrics',cycle=i)
        lock(True)
        r.until(lambda:rendered(button,'button'))
        r.sample('locked',cycle=i)
        r.js("document.querySelector('button').click();true",button)
        r.until(lambda:not r.ask('status')['windows'][lyrics][1])
        assert r.ask('off')
        r.sample('off',cycle=i)
    r.wait('idle',int(wait))
