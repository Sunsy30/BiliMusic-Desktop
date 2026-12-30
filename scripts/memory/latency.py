"""S2 first usable tray per fresh process, followed by a warm reopen."""
from mac import Run, clock
from pathlib import Path
import sys
import time

a, b, out = sys.argv[1:]
Path(out).mkdir(exist_ok=False)
for i in range(30):
    modes = [('A', a), ('B', b)]
    for mode, exe in (modes if i % 2 == 0 else reversed(modes)):
        with Run(exe, Path(out) / f'{mode}{i}.jsonl') as r:
            r.home()
            time.sleep(1)
            r.sample('base')
            for kind in ('first', 'warm'):
                start = clock()
                assert r.ask('panel')
                r.until(lambda: r.js("!!document.querySelector('.tray-player-actions button:not(:disabled)')", 'tray-player')
                        and r.ask('status')['windows']['tray-player'][0], delay=.005)
                r.sample(kind, ms=round((clock()-start)*1000, 2))
                assert r.ask('dismiss')
                r.until(lambda: not r.ask('status')['windows']['tray-player'][0])
