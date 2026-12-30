"""Measure an enabled play/pause control with a real playing local track."""
from pathlib import Path
from mac import Run, clock
import sys
import time

a, b, signal, out = sys.argv[1:]
Path(out).mkdir(exist_ok=False)
for i in range(30):
    modes = [('A', a), ('B', b)]
    for mode, exe in (modes if i % 2 == 0 else reversed(modes)):
        with Run(exe, Path(out) / f'{mode}{i}.jsonl', signal) as r:
            r.home()
            r.js("""[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='音乐库' || b.ariaLabel==='音乐库')?.click()""")
            r.click('#library-tab-local')
            r.click('[data-focus=local-play]')
            time.sleep(1)
            for kind in ('first', 'warm'):
                start = clock()
                assert r.ask('panel')
                def enabled(action):
                    return r.js(f"""!!document.querySelector('.tray-player-toggle:not(:disabled)[aria-label="{action}"]')""", 'tray-player')
                r.until(lambda:enabled('暂停') and r.ask('status')['windows']['tray-player'][0], delay=.005)
                r.sample(kind, ms=round((clock()-start)*1000, 2))
                if i == 0:
                    for target in ['播放', '暂停']:
                        r.js("document.querySelector('.tray-player-toggle').click();true",'tray-player')
                        r.until(lambda:enabled(target))
                        r.log('confirmed', target=target)
                assert r.ask('dismiss')
                r.until(lambda: not r.ask('status')['windows']['tray-player'][0])
