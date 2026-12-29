"""Non-zero document ledger regression. Only run against an isolated candidate."""
from mac import Run
import json, sys, time

MIB = 2**20
with Run(sys.argv[1], sys.argv[2]) as r:
    r.home()
    for label in ['main', 'floating-lyrics']:
        if label != 'main':
            assert r.ask('on')

        def js(expr):
            return r.js(expr, label)

        def reload(old):
            js('setTimeout(()=>location.reload(),10);true')
            r.until(lambda: js('!!window.__BM_DOCUMENT__ && window.__BM_DOCUMENT__!=='+json.dumps(old)))
            return js('window.__BM_DOCUMENT__')

        def send(session, sequence, size, outcome='applied'):
            request = json.dumps(dict(session=session, sequence=sequence, bytes=size*MIB))
            js('window.reply=null;window.__TAURI_INTERNALS__.invoke("drawing_budget_lease",'+request+').then(v=>window.reply=v);true')
            r.until(lambda: js('!!window.reply'))
            result = js('window.reply')
            r.sample(label+'-'+outcome, sequence=sequence, requested=size, result=result)
            assert result[outcome], result

        r.until(lambda: js('!!window.__BM_DOCUMENT__'))
        original = js('window.__BM_DOCUMENT__')
        send(original, 100, 4)
        delayed = reload(original)
        time.sleep(5.5)
        assert r.sample(label+'-reload')['leases'] == [0, 0]
        now = reload(delayed)
        send(now, 100, 4)
        send(delayed, 1, 2, 'revoked')
        send(original, 101, 0, 'revoked')
        send(now, 101, 5)
        assert r.ask('status')['leases'] == [1, 5*MIB]
        if label == 'main':
            reload(now)
            r.home()
        else:
            assert r.ask('off')
        r.until(lambda: r.ask('status')['leases'] == [0, 0])
        r.sample(label+'-released')
