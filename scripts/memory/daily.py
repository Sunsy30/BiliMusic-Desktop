"""S1/S6-A, no remote media, no user library. Feed a long generated file."""
from mac import Run, clock
import sys

with Run(*sys.argv[1:]) as r:
    r.home()
    r.wait('cold',60)
    r.js("""(()=>{let p=HTMLMediaElement.prototype, play=p.play;
        window.stalls=0;
        p.play=function(...args){if(this instanceof HTMLAudioElement && this!==window.signal){
            window.signal=this; this.addEventListener('waiting',()=>stalls++)
        }return play.apply(this,args)}
    })()""")
    r.js("""[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='音乐库' || b.ariaLabel==='音乐库')?.click()""")
    r.click('#library-tab-local')
    r.click('[data-focus=local-play]')
    r.until(lambda:r.js('!!window.signal && !signal.paused && signal.currentTime>0'),10)
    def check(stage):
        data=r.js('[signal.currentTime, signal.paused, signal.readyState, stalls]')
        r.log(stage, media=data)
        assert data and not data[1] and data[2]>=2
    check('start')
    r.wait('front',300)
    for action in ['min','hide']:
        check('before-'+action)
        assert r.ask(action)
        r.wait(action,600)
        start=clock()
        assert r.ask('show')
        r.until(lambda:r.js("!document.hidden && !!document.querySelector('#root button')"))
        r.log('restore',ms=round(1000*(clock()-start),2))
        check('after-'+action)
        r.wait('restored',5,.25)
