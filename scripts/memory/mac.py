"""Mac measurement build only. Run one GUI subject at a time."""
import ctypes as c
import json
import os
from pathlib import Path
import select
import subprocess as sp
import time

lib = c.CDLL('/usr/lib/libproc.dylib')
clock = time.monotonic


def processes():
    buf = (c.c_int32 * 16384)()
    n = lib.proc_listallpids(buf, c.sizeof(buf))
    assert 0 < n < len(buf)
    return set(buf[:n])


def footprint(root, skip):
    owner = lib.responsibility_get_pid_responsible_for_pid(root)
    assert owner > 0
    rows = {}
    for pid in processes() - skip:
        if pid == root:
            role = 'host'
        else:
            name = c.create_string_buffer(256)
            if not lib.proc_name(pid, name, len(name)):
                continue
            if not name.value.startswith(b'com.apple.WebKit.'):
                continue
            if lib.responsibility_get_pid_responsible_for_pid(pid) != owner:
                continue
            role = name.value.decode().split('.')[-1]
        # Darwin rusage_info_v0: UUID, user/system ticks, ..., footprint, start, exit
        usage = (c.c_uint64 * 12)()
        if not lib.proc_pid_rusage(pid, 0, c.byref(usage)):
            rows[f'{pid}/{usage[10]}'] = [role, usage[9], usage[2]+usage[3]]
    assert any(r[0]=='host' for r in rows.values())
    return rows


class Run:
    def __init__(self, exe, output, signal=None):
        self.skip = processes()
        self.start = clock()
        self.out = Path(output).open('x')
        env = dict(os.environ)
        env.pop('M17_SIGNAL', None)
        if signal:
            env['M17_SIGNAL'] = str(Path(signal).resolve())
        self.p = sp.Popen([str(Path(exe).resolve())], stdin=sp.PIPE, stdout=sp.PIPE,
                          text=True, env=env)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        try:
            self.p.stdin.close()
        except BrokenPipeError:
            if not args[0]:
                raise
        try:
            self.p.wait(6)
        except sp.TimeoutExpired:
            self.p.terminate()
            self.p.wait(4)
        self.out.close()

    def ask(self, message):
        print(message, file=self.p.stdin, flush=True)
        while select.select([self.p.stdout], [], [], 10)[0]:
            line = self.p.stdout.readline()
            if not line:
                raise RuntimeError('probe exited')
            if line.startswith('M17 '):
                return json.loads(line[4:])
        raise TimeoutError(message[:50])

    def js(self, script, window='main'):
        return self.ask(window+' '+' '.join(script.splitlines()))

    def log(self, stage, **data):
        print(json.dumps(dict(t=round(clock()-self.start,4), stage=stage, **data)),
              file=self.out, flush=True)

    def sample(self, stage, status=True, **data):
        view = self.ask('status') if status else None
        if status and view is None:
            raise RuntimeError('missing window census')
        rows = footprint(self.p.pid, self.skip)
        mib = round(sum(r[1] for r in rows.values()) / 2**20, 3)
        self.log(stage, view=view, mib=mib, processes=rows, **data)
        if mib > 1100:
            raise MemoryError(stage)
        return view

    def wait(self, stage, seconds, interval=5, **data):
        start = clock()
        due = 0
        while True:
            due = min(seconds, due+interval)
            time.sleep(max(0,start+due-clock()))
            self.sample(stage, seconds=due, **data)
            if due == seconds:
                return

    def until(self, fn, seconds=4, delay=.02):
        start = clock()
        while not fn():
            if clock()-start > seconds:
                raise TimeoutError('condition not met')
            time.sleep(delay)
        return round(1000*(clock()-start),2)

    def click(self, selector):
        self.until(lambda:self.js(f'(()=>{{let b=document.querySelector({json.dumps(selector)}); if(!b||b.disabled)return false;b.click();return true}})()'))

    def home(self):
        self.until(lambda:self.js("!!document.querySelector('#root button')"),10)

def subscriptions(run, label):
    """Tauri 2.12.7 JS callback IDs. Missing documents are not zero counts."""
    return run.js("""(() => {
        const table=window.__internal_unstable_listeners_object_id__, live=window.__TAURI_INTERNALS__?.callbacks;
        return table && live ? Object.fromEntries(Object.getOwnPropertyNames(table)
          .map(k=>[k,Object.getOwnPropertyNames(table[k]).filter(id=>live.has(table[k][id].handlerId)).length])) : null
    })()""", label)
