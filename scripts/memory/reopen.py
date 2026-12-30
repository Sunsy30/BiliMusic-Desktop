"""Exercise deferred activation, real 30-second teardown and stale actions."""
from mac import Run, subscriptions
import json, os, sys, time

label = 'tray-player'
with Run(sys.argv[1], sys.argv[2]) as r:
    r.home()
    def active():
        return r.js("!!window.__BM_DOCUMENT__ && !!document.querySelector('.tray-player-actions button')", label) and r.ask('status')['windows'][label][0]

    def subscribed():
        return (subscriptions(r, label) or {}).get('tray-player-state', 0)

    assert r.ask('panel')
    r.until(active)
    r.until(lambda:subscribed() == 1)
    old = r.js('window.__BM_DOCUMENT__', label)
    r.sample('visible', callbacks=subscriptions(r,label))
    assert r.ask('dismiss')
    if 'M17_GRACE' not in os.environ:
        r.until(lambda:subscribed() == 0)
        r.sample('hidden', callbacks=subscriptions(r,label))
    r.until(lambda:label not in r.ask('status')['windows'], seconds=35, delay=.1)
    r.sample('destroyed')
    assert r.ask('panel')
    r.until(active)
    assert r.js('window.__BM_DOCUMENT__',label) != old
    stale = json.dumps(dict(document=old, action=dict(action='dismiss')))
    r.js('window.rejected=null;window.__TAURI_INTERNALS__.invoke("tray_player_action",'+stale+').then(()=>window.rejected=false,()=>window.rejected=true);true', label)
    r.until(lambda:r.js('window.rejected',label))
    time.sleep(.2)
    assert active() and subscribed() == 1
    r.sample('stale-rejected',callbacks=subscriptions(r,label))
