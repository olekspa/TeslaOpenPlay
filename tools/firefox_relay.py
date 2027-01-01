"""Feed only the selected OpenPlay media handles to the Firefox container."""
import os
import json
import pathlib
import queue
import re
import select
import subprocess
import threading
import time
import urllib.error
import urllib.request

BASE = 'http://127.0.0.1:18787'
CONTAINER = 'openplay-browser-gpu'


def read_range(path, start, end):
    if not re.fullmatch('/api/youtube/media/[A-Za-z0-9_-]{32}', path) or not 0 <= start <= end < start + 1048576:
        raise ValueError('Invalid media request')
    req = urllib.request.Request(BASE + path, headers={'Range': f'bytes={start}-{end}'})
    with urllib.request.urlopen(req, timeout=9) as res:
        match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', res.headers.get('Content-Range', ''))
        if res.status != 206 or not match or int(match[1]) != start or int(match[2]) > end:
            raise ValueError('Unexpected media range')
        data = res.read(end-start+1)
        if len(data) != int(match[2])-start+1:
            raise ValueError('Incomplete media range')
        return data, int(match[3])


def resolve_media(video_id, quality):
    target = 480 if quality == '480p30' else 720
    url = BASE + '/api/youtube/streams/' + video_id + ('?quality=480' if target == 480 else '')
    # The app allows 16s per lookup. Leave time for navigation and capture controls.
    deadline = time.monotonic() + 28
    best = None
    url += ('&' if '?' in url else '?') + 'reuse=1'
    for attempt in range(2):
        try:
            with urllib.request.urlopen(url, timeout=min(17, max(1, deadline-time.monotonic()))) as res:
                item = json.load(res)
            print(f"Firefox lookup attempt={attempt+1} height={int(item.get('height') or 0)}", flush=True)
            if best is None or item.get('height', 0) > best.get('height', 0):
                best = item
            if best.get('height', 0) >= target:
                break
        except (OSError, ValueError) as error:
            reason = f'http-{error.code}' if isinstance(error, urllib.error.HTTPError) else type(error).__name__
            print(f'Firefox lookup attempt={attempt+1} reason={reason}', flush=True)
            if isinstance(error, urllib.error.HTTPError):
                terminal = error.code not in (502, 504) or b'Live streams are not supported' in error.read(512)
                error.close()
                if terminal and best is None:
                    raise
                if terminal:
                    break
            if attempt and best is None:
                raise
        if not attempt:
            print('Firefox retrying media lookup before opening the player.', flush=True)
            # Only keep the full backoff after an actual failure.
            time.sleep(0.1 if best is not None else 0.4)
    return best


class Relay:
    def __init__(self, video_id, offset, skip=True, quality=None):
        if not re.fullmatch('[A-Za-z0-9_-]{11}', video_id) or not 0 <= offset <= 604800:
            raise ValueError('Invalid selection')
        item = resolve_media(video_id, quality)
        self.paths = {'video': item['streamUrl'], 'audio': item.get('audioUrl')}
        self.video_id = video_id
        skips = []
        if skip:
            try:
                with urllib.request.urlopen(BASE+'/api/youtube/sponsors/'+video_id, timeout=2) as response:
                    for entry in json.load(response)['segments'][:100]:
                        lo, hi = entry['segment']
                        if 0 <= lo < hi <= 604800:
                            skips.append([float(lo), float(hi)])
            except (ValueError, OSError, KeyError, TypeError):
                pass
        code = pathlib.Path(__file__).with_name('firefox_native.py').read_text()
        self.proc = subprocess.Popen(['docker','exec','-i','--user','1000:1000',CONTAINER,
            'python3','-c',code,video_id,str(offset),json.dumps(bool(self.paths['audio'])),json.dumps(skips),
            'webm' if item.get('audioContainer') == 'webm' else 'mp4'],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.done = threading.Event()
        if select.select([self.proc.stdout],[],[],5)[0]:
            self.url = self.proc.stdout.readline(256).decode().strip()
        if not re.fullmatch(r'http://127\.0\.0\.1:\d+/[a-f0-9]{32}/watch\?v='+video_id, getattr(self,'url','')):
            self.proc.stdin.close()
            self.proc.terminate()
            raise OSError('Local Firefox source unavailable')
        threading.Thread(target=self.serve, daemon=True).start()

    def close(self):
        self.done.set()

    def transfer(self, track, lo, hi):
        data, total = b'', 0
        for _ in range(2):
            if self.done.is_set():
                return
            try:
                data, total = read_range(self.paths[track], lo, hi)
                break
            except (OSError, ValueError, TypeError, KeyError):
                continue
        with self.output:
            if self.done.is_set():
                return
            try:
                self.proc.stdin.write(f'{track} {len(data)} {total}\n'.encode())
                self.proc.stdin.write(data)
                self.proc.stdin.flush()
            except (OSError, ValueError):
                self.done.set()

    def serve_track(self, track, requests):
        while not self.done.is_set():
            try:
                lo, hi = requests.get(timeout=1)
            except queue.Empty:
                continue
            self.transfer(track, lo, hi)

    def serve(self):
        self.output = threading.Lock()
        channels = {track: queue.Queue(maxsize=1) for track in self.paths}
        for track, requests in channels.items():
            threading.Thread(target=self.serve_track, args=(track, requests), daemon=True).start()
        pending = b''
        try:
            while not self.done.is_set():
                if not select.select([self.proc.stdout], [], [], 1)[0]:
                    continue
                chunk = os.read(self.proc.stdout.fileno(), 256)
                if not chunk:
                    break
                pending += chunk
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    track, lo, hi = line.decode().split()
                    if track not in self.paths:
                        return
                    channels[track].put_nowait((int(lo), int(hi)))
                if len(pending) > 100:
                    break
        except (OSError, ValueError, queue.Full):
            pass
        finally:
            self.done.set()
            try:
                self.proc.stdin.close()
                self.proc.wait(timeout=4)
            except (OSError, subprocess.TimeoutExpired):
                self.proc.terminate()
            self.proc.stdout.close()
