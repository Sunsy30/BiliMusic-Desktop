from mac import *
from http.server import ThreadingHTTPServer,SimpleHTTPRequestHandler
import threading
base=Path(__file__).resolve().parent
class Local(SimpleHTTPRequestHandler):
    def __init__(self,*args,**kw):
        super().__init__(*args,directory='dist',**kw)
    def log_message(self,*a):pass
    def end_headers(self):
        self.send_header('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'none'")
        super().end_headers()
server=ThreadingHTTPServer(('127.0.0.1',0),Local)
threading.Thread(target=server.serve_forever,daemon=True).start()
for i in range(5):
    for role in (['native','web'] if i%2 else ['web','native']):
        skip=processes()
        with sp.Popen([str(base/'unlock'),f'http://127.0.0.1:{server.server_port}/',role],stdout=sp.PIPE,text=True) as p:
            for line in p.stdout:
                data=footprint(p.pid,skip)
                print(json.dumps(dict(pair=i,role=role,event=line.strip(),mib=sum(r[1] for r in data.values())/2**20,rows=data)),flush=True)
            assert p.wait(5)==0
server.shutdown()
