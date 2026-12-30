"""Mac R65/R66 probe only. Fail closed on missing acknowledgments."""
from mac import Run
import os
from pathlib import Path
import sys

exe, out = sys.argv[1:]
folder = Path(out)
folder.mkdir(exist_ok=False)
lyrics = 'floating-lyrics'
unlock = lyrics+'-unlock'
tray = 'tray-player'


def configure(r):
    r.js('window.lockResult=0;window.__TAURI_INTERNALS__.invoke("floating_lyrics_configure",{locked:true}).then(()=>window.lockResult=1,()=>window.lockResult=-1);0')
    r.until(lambda: r.js('lockResult') == 1)


with Run(exe, folder/'reverse.jsonl') as r:
    r.home()
    assert r.ask('panel') and r.ask('panel')
    r.until(lambda: r.js("!!document.querySelector('.tray-player-toggle')", tray))
    assert r.sample('double')['windows'][tray][0]
    assert r.ask('dismiss')
    configure(r)
    for i in range(3):
        assert r.ask('on')
        r.until(lambda: r.ask('status')['windows'][lyrics][1])
        assert r.js("!!document.querySelector('button')", unlock)
        assert r.ask('hide')
        assert r.sample('hidden-main', cycle=i)['windows'][lyrics][0]
        assert r.ask('off')
        assert not {lyrics, unlock}.intersection(r.ask('status')['windows'])
        assert r.ask('show')
    r.wait('retired', 32)
    assert set(r.ask('status')['windows']) == {'main'}
    assert r.ask('panel')
    r.until(lambda: r.js("!!document.querySelector('.tray-player-toggle')", tray))
    r.sample('rebuilt')

os.environ['M17_NO_ACK'] = '1'
with Run(exe, folder/'missing-ack.jsonl') as r:
    r.home()
    assert r.ask('on')
    configure(r)
    assert unlock in r.ask('status')['windows']
    for i in range(45):
        r.wait('not-ready', .1)
        assert not r.ask('status')['windows'][lyrics][1]
    assert unlock not in r.ask('status')['windows']
    assert r.ask('off')
