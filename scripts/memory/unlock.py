"""Lose a previously acknowledged channel while main is hidden, then re-lock."""
from mac import Run, subscriptions
import sys, json, time

L = 'floating-lyrics'
U = L+'-unlock'
with Run(sys.argv[1],sys.argv[2]) as r:
    r.home()
    assert r.ask('on') and r.ask('hide')
    def transparent():
        return r.ask('status')['windows'][L][1]

    def lock():
        r.js('window.__TAURI_INTERNALS__.invoke("floating_lyrics_configure",{locked:true});true')
        r.until(transparent)
        r.sample('locked', callbacks=subscriptions(r,U))
        return r.js('window.__BM_DOCUMENT__',U)

    for fault in ['document.open();document.write("<p>load failure</p>");document.close()',
                  'location.reload()', 'document.querySelector("button").remove()']:
        old=lock()
        assert old
        r.js('setTimeout(()=>{'+fault+'},10);true',U)
        recovery=r.until(lambda:not transparent(),seconds=6)
        r.until(lambda:U not in r.ask('status')['windows'])
        view=r.sample('recovered',fault=fault,ms=recovery)
        assert not view['windows']['main'][0]
        if len(view['windows'][L])>6:
            assert view['windows'][L][6]
        new=lock()
        assert new and new!=old
        for cmd in ['floating_lyrics_unlock_ready','floating_lyrics_unlock']:
            r.js('window.stale=null;window.__TAURI_INTERNALS__.invoke("'+cmd+'",{document:'+json.dumps(old)+'}).then(()=>window.stale=false,()=>window.stale=true);true',U)
            r.until(lambda:r.js('window.stale',U))
            assert transparent()
        r.js('document.querySelector("button").click();true',U)
        r.until(lambda:not transparent() and U not in r.ask('status')['windows'])
        r.sample('clicked')
    assert r.ask('off')
    time.sleep(.5)
    r.sample('closed')
