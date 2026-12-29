"""#394 R62. Loopback-only fixture server. Never serves arbitrary paths."""
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
import urllib.request
import urllib.error

FILES = ('tone.wav', 'aac.m4a', 'fragment.mp4')


def generate(folder):
    def ff(*args):
        subprocess.run(['ffmpeg', '-nostdin', '-loglevel', 'error', *args], cwd=folder, check=True)
    ff('-f', 'lavfi', '-i', 'sine=frequency=997:duration=4', '-ar', '48000', '-ac', '2', FILES[0])
    ff('-i', FILES[0], '-c:a', 'aac', FILES[1])
    ff('-i', FILES[1], '-c:a', 'copy', '-movflags', 'empty_moov+frag_keyframe+default_base_moof', FILES[2])
    for name in FILES:
        print(name, hashlib.sha256((folder / name).read_bytes()).hexdigest(), flush=True)
        ff('-i', name, '-map', '0:a', '-f', 'hash', '-')


def handler(folder):
    class Handler(BaseHTTPRequestHandler):
        def do_HEAD(self):
            self.serve(False)

        def do_GET(self):
            self.serve(True)

        def serve(self, body):
            name = self.path[1:]
            if name not in FILES:
                return self.send_error(404)
            data = (folder / name).read_bytes()
            n = len(data)
            value = self.headers.get('Range')
            start, end = 0, n-1
            if value is not None:
                m = re.fullmatch(r'bytes=(\d{0,16})-(\d{0,16})', value)
                if m and any(m.groups()):
                    a, b = m.groups()
                    start = int(a) if a else max(0, n-int(b))
                    end = min(n-1, int(b)) if a and b else n-1
                else:
                    start = n
                if start > end:
                    self.send_response(416)
                    self.send_header('Content-Range', f'bytes */{n}')
                    self.end_headers()
                    return
            self.send_response(206 if value else 200)
            if value:
                self.send_header('Content-Range', f'bytes {start}-{end}/{n}')
            self.send_header('Accept-Ranges', 'bytes')
            self.send_header('Content-Type', 'audio/wav' if name.endswith('wav') else 'audio/mp4')
            self.send_header('Content-Length', str(end-start+1))
            self.end_headers()
            if body:
                self.wfile.write(data[start:end+1])
            print(name, value, start, end, flush=True)
    return Handler


def check(folder, origin):
    for name in FILES:
        data = (folder / name).read_bytes()
        for part, expected in [(None, data), ('3-10', data[3:11]), ('-7', data[-7:]), ('10-', data[10:])]:
            headers = {'Range': 'bytes='+part} if part else {}
            with urllib.request.urlopen(urllib.request.Request(origin+name, headers=headers), timeout=3) as r:
                assert r.status == (206 if part else 200) and r.read() == expected
        try:
            urllib.request.urlopen(urllib.request.Request(origin+name, headers={'Range': f'bytes={len(data)}-'}), timeout=3)
        except urllib.error.HTTPError as exc:
            assert exc.code == 416
        else:
            raise AssertionError(name)


def desktop(folder, origin):
    for cmd in ['pkg-config --modversion webkit2gtk-4.1', 'gst-inspect-1.0 --version', 'pactl info', 'wpctl status']:
        if shutil.which(cmd.split()[0]):
            subprocess.run(cmd.split(), timeout=5, check=False)
    for element in ('wavparse','qtdemux','aacparse','avdec_aac','faad','pulsesink','pipewiresink'):
        if shutil.which('gst-inspect-1.0'):
            print(element, subprocess.run(['gst-inspect-1.0', element],stdout=subprocess.DEVNULL,check=False).returncode)
    import gi
    gi.require_version('WebKit2', '4.1')
    gi.require_version('Gtk', '3.0')
    from gi.repository import WebKit2, Gtk
    print('WebKitGTK',WebKit2.get_major_version(),WebKit2.get_minor_version(),WebKit2.get_micro_version())
    win = Gtk.Window()
    win.set_default_size(620, 640)
    view = WebKit2.WebView()
    view.connect('notify::title',lambda v,_: print(v.get_title(),flush=True))
    win.connect('destroy',Gtk.main_quit)
    win.add(view)
    win.show_all()
    page = ''.join(f'<p>{kind} {name}<audio controls preload="none" src="{base}{name}"></audio>' for kind,base in [('file',''),('Range',origin)] for name in FILES)
    view.load_html(page+"""<script>for(const a of document.querySelectorAll('audio'))
    for(const k of ['playing','error','ended','stalled','seeked'])a.addEventListener(k,()=>document.title=JSON.stringify([a.src,k,a.currentTime,a.error?.code]))</script>""", folder.as_uri()+'/')
    Gtk.main()


if __name__ == '__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--check',action='store_true')
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp)
        generate(root)
        with ThreadingHTTPServer(('127.0.0.1',0),handler(root)) as server:
            origin=f'http://127.0.0.1:{server.server_port}/'
            threading.Thread(target=server.serve_forever,daemon=True).start()
            try:
                check(root,origin)
                print('range PASS',root,origin,flush=True)
                if not parser.parse_args().check:
                    desktop(root,origin)
            finally:
                server.shutdown()
