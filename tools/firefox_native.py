"""Loopback-only player inside the Firefox container. Media arrives over docker exec."""
import http.server
import json
import re
import secrets
import sys
import threading

PAGE = """<!doctype html><meta charset=utf-8><title>OpenPlay</title>
<style>body{margin:0;background:black}#movie_player,video{width:100vw;height:100vh}
button{position:fixed;top:0;left:0;width:64px;height:64px;opacity:0;cursor:none}
*{cursor:none}</style>
<div id=movie_player><video playsinline preload=auto src="video"></video>
<button class=ytp-fullscreen-button>Fullscreen</button></div>
<script>
const v=document.querySelector('video'), p=document.querySelector('#movie_player');
window.skips=SKIPS;
const a=SEPARATE ? new Audio('audio') : v;
if(a!==v)v.muted=true;
let playing=false, offset=START, skipped=-1;
function seek(t){
  v.currentTime=Math.max(0,t);
  if(a!==v)a.currentTime=v.currentTime;
}
function start(){
  playing=true;
  if(offset){seek(offset);offset=0}
  v.play().catch(()=>{});
  if(a!==v)a.play().catch(()=>{});
}
function pause(){playing=false;v.pause();a.pause()}
function sync(){
  if (!playing || v.ended) return;
  if (a!==v) {
    if(v.readyState<3){a.pause();return}
    if(a.readyState<3){v.pause();return}
    if(v.paused)v.play().catch(()=>{});
    if(a.paused)a.play().catch(()=>{});
    const drift=v.currentTime-a.currentTime;
    if(Math.abs(drift)>.25)v.currentTime=a.currentTime;
    else v.playbackRate=Math.abs(drift)<.025?1:drift>0?.96:1.04;
  }
  for(const [lo,hi] of window.skips||[]){
    if(a.currentTime>=lo && a.currentTime<hi && skipped!==lo){skipped=lo;seek(hi);break}
  }
}
v.onended=pause;
if(navigator.mediaSession){
  navigator.mediaSession.setActionHandler('pause',pause);
  navigator.mediaSession.setActionHandler('play',start);
}
document.querySelector('button').onclick=()=>p.requestFullscreen();
document.addEventListener('keydown',e=>{
  if(e.key==='p')start();
  if(e.key==='k'){playing?pause():start()}
  if(e.key==='j'||e.key==='l')seek(a.currentTime+(e.key==='j'?-10:10));
});
window.nativePlayer={start,pause,seek,get playing(){return playing},audio:a};
setInterval(sync,100);
</script>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get('Host') != self.server.host:
            return self.send_error(403)
        if self.path == self.server.watch:
            data = self.server.page
            mime = 'text/html; charset=utf-8'
            content_range = None
        elif self.path in self.server.media:
            track = self.server.media[self.path]
            match = re.fullmatch(r'bytes=(\d{1,15})-(\d{0,15})', self.headers.get('Range', 'bytes=0-'))
            if not match:
                return self.send_error(416)
            start = int(match[1])
            end = min(start + 1048575, int(match[2]) if match[2] else start + 1048575)
            if end < start:
                return self.send_error(416)
            # One in-flight request per track. A slow video read cannot block audio.
            with self.server.locks[track]:
                if self.server.closed.is_set():
                    return self.send_error(502)
                event = self.server.events[track]
                event.clear()
                with self.server.output:
                    print(track, start, end, flush=True)
                if not event.wait(25) or self.server.closed.is_set():
                    self.server.closed.set()
                    return self.send_error(502)
                data, total = self.server.results[track]
            size = len(data)
            if not size:
                return self.send_error(502)
            content_range = f'bytes {start}-{start+size-1}/{total}'
            mime = 'audio/' + self.server.audio_container if track == 'audio' else 'video/mp4'
        else:
            return self.send_error(404)
        self.send_response(206 if content_range else 200)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'none'; media-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'")
        if content_range:
            self.send_header('Content-Range', content_range)
            self.send_header('Accept-Ranges', 'bytes')
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass


if __name__ == '__main__':
    video_id, offset, separate, skips = sys.argv[1:5]
    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        server.output = threading.Lock()
        server.audio_container = 'webm' if sys.argv[5:] == ['webm'] else 'mp4'
        server.closed = threading.Event()
        server.locks = {k: threading.Lock() for k in ('audio', 'video')}
        server.events = {k: threading.Event() for k in server.locks}
        server.results = {}
        server.host = '127.0.0.1:' + str(server.server_port)
        prefix = '/' + secrets.token_hex(16) + '/'
        server.watch = prefix + 'watch?v=' + video_id
        server.media = {prefix + k: k for k in ('video','audio')}
        server.page = PAGE.replace('SKIPS',skips).replace('SEPARATE',separate).replace('START',str(int(offset))).encode()
        print('http://' + server.host + server.watch, flush=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            pipe = sys.stdin.buffer
            while not server.closed.is_set():
                line = pipe.readline(80)
                if not line:
                    break
                track, size, total = line.decode().split()
                size, total = int(size), int(total)
                if track not in server.events or not 0 <= size <= 1048576:
                    break
                data = pipe.read(size)
                if len(data) != size:
                    break
                server.results[track] = data, total
                server.events[track].set()
        finally:
            server.closed.set()
            for event in server.events.values():
                event.set()
            server.shutdown()
