"""Loopback-only diagnostics for the short-lived VM browser capture.

This is not a remote-facing service. It permits only fixed commands and media
paths and does not persist or log browser/session contents.
"""
import base64
import binascii
from contextlib import contextmanager
import http.server
import json
import os
import pathlib
import queue
import re
import secrets
import shlex
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlsplit

VM_LOCAL = os.environ.get('OPENPLAY_VM_LOCAL') == '1'
if VM_LOCAL and sys.platform == 'win32':
    raise RuntimeError('VM-local mode requires the Linux VM')
SSH = (['bash', '-c'] if VM_LOCAL else
       ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--',
        os.environ.get('OPENPLAY_CAPTURE_SSH_TARGET', 'openplay-capture')])
HOP = '' if VM_LOCAL else os.environ.get('OPENPLAY_CAPTURE_SSH_HOP', '').strip()
if HOP:
    HOP += ' '
PREFIX = HOP + 'docker exec --user 1000:1000 '
CONTAINER = 'openplay-browser-gpu'
ORIGINS = {'http://127.0.0.1:5173'}
CONTROL_LOCK = threading.Lock()
CONTROL_ACTIVITY = threading.Lock()
CAPTURE_LOCK = threading.Lock()
STOPPING = threading.Event()
capture_process = None
capture_run_id = None
capture_quality = None
capture_lease = None
source_video_id = None
source_idle_at = None
source_resume_at = None
SOURCE_IDLE_SECONDS = 120
capture_controls_pending = 0
library_cancel = None
YOUTUBE_PAGES = {'home', 'subscriptions', 'history', 'watch-later', 'liked', 'search'}


class AdapterStopping(Exception):
    pass


@contextmanager
def capture_controls():
    global capture_controls_pending
    with CONTROL_ACTIVITY:
        capture_controls_pending += 1
        if library_cancel is not None:
            library_cancel.set()
    try:
        with CONTROL_LOCK:
            if STOPPING.is_set():
                raise AdapterStopping()
            yield
    finally:
        with CONTROL_ACTIVITY:
            capture_controls_pending -= 1


def read_youtube_library(view, query, cancel):
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_text(encoding='utf-8')
    command = ['docker', 'exec', '-i', '--user', '1000:1000', CONTAINER,
               'timeout', '-k', '3', '28', 'python3', '-c', script, '--interruptible', view, query]
    with tempfile.TemporaryFile() as output, subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=output, stderr=subprocess.DEVNULL, bufsize=0) as process:
        deadline = time.monotonic() + 35
        try:
            while process.poll() is None:
                if cancel.wait(0.1) or STOPPING.is_set():
                    try:
                        process.stdin.write(b'\n')
                    except BrokenPipeError:
                        pass
                    process.wait(timeout=max(0, deadline - time.monotonic()))
                    raise BlockingIOError('Firefox playback took priority. Open the library again to refresh it.')
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired('Firefox library', 35)
            output.seek(0)
            payload = output.read(90_001)
            if process.returncode or len(payload) > 90_000:
                raise OSError('Could not read the signed-in YouTube browser')
            return json.loads(payload)
        finally:
            if process.poll() is None:
                process.kill()


def youtube_library(view, query):
    """Read a separate tab without interrupting an active Firefox capture."""
    global library_cancel
    if not VM_LOCAL:
        raise ValueError('Signed-in browsing requires the adapter on the capture host')
    if view not in YOUTUBE_PAGES or len(query) > 180 or (view == 'search') != bool(query):
        raise ValueError('Invalid YouTube library request')
    with CONTROL_ACTIVITY:
        if capture_controls_pending or not CONTROL_LOCK.acquire(blocking=False):
            raise BlockingIOError('Firefox is busy. Try again in a moment.')
        cancel = library_cancel = threading.Event()
    try:
        if STOPPING.is_set():
            raise BlockingIOError('Firefox capture is shutting down.')
        with CAPTURE_LOCK:
            if capture_process is not None and capture_process.poll() is None:
                raise BlockingIOError('Stop Firefox capture before opening your YouTube library')
        return read_youtube_library(view, query, cancel)
    finally:
        with CONTROL_ACTIVITY:
            library_cancel = None
            CONTROL_LOCK.release()


class MediaReader:
    """Serialize media reads over one private SSH stdio channel."""
    def __init__(self):
        self.lock = threading.Lock()
        self.process = None
        self.replies = None

    def _start(self):
        source = pathlib.Path(__file__).with_name('vm_capture_reader.py').read_bytes()
        encoded = base64.b64encode(source).decode('ascii')
        expression = "exec(__import__('base64').b64decode('" + encoded + "'))"
        inner = 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 -u -c ' + shlex.quote(expression)
        remote = inner if VM_LOCAL else (HOP + shlex.quote(inner))
        self.process = subprocess.Popen(SSH + [remote], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        self.replies = queue.Queue()
        process, replies = self.process, self.replies
        def pump():
            while True:
                line = process.stdout.readline(12 * 1024 * 1024)
                replies.put(line)
                if not line:
                    return
        threading.Thread(target=pump, daemon=True).start()

    def _reset(self):
        if self.process is not None:
            try: self.process.terminate()
            except OSError: pass
            for stream in (self.process.stdin, self.process.stdout):
                try: stream.close()
                except OSError: pass
        self.process = None
        self.replies = None

    def read(self, name, token):
        with self.lock:
            if self.process is None or self.process.poll() is not None:
                self._reset()
                self._start()
            try:
                request = json.dumps({'name': name, 'token': token}, separators=(',', ':')).encode() + b'\n'
                self.process.stdin.write(request)
                self.process.stdin.flush()
                reply = self.replies.get(timeout=15)
                if not reply or not reply.endswith(b'\n'):
                    raise OSError('Media reader disconnected')
                data = json.loads(reply)
                if 'error' in data:
                    return None
                result = base64.b64decode(data['data'], validate=True)
                if len(result) > 8 * 1024 * 1024:
                    raise ValueError('Media response too large')
                return result
            except queue.Empty:
                self._reset()
                raise TimeoutError('Media reader timed out')
            except (OSError, ValueError, KeyError, TypeError, binascii.Error):
                self._reset()
                raise OSError('Media reader failed')


media_reader = MediaReader()


def playlist_ready(run_id):
    if not re.fullmatch(r'[0-9a-f]{32}', run_id or ''):
        return False
    remote = PREFIX + CONTAINER + ' test -s /dev/shm/openplay-live/' + run_id + '/index.m3u8'
    result = subprocess.run(SSH + [remote], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12)
    if result.returncode not in (0, 1):
        raise OSError('Cannot check capture playlist')
    return result.returncode == 0


def update_capture_source(run_id, video_id):
    """Update the owned capture's transient source marker after a video change."""
    if not re.fullmatch(r'[0-9a-f]{32}', run_id or '') or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id or ''):
        raise ValueError('Invalid capture identity')
    code = '''import os, sys
token, video = sys.argv[1:]
root = '/dev/shm/openplay-live/' + token + '/'
with open(root + 'encoder.pid') as f: pid = int(f.read())
with open('/proc/%d/cmdline' % pid, 'rb') as f: cmd = f.read().split(b'\\0')
if ('comment=openplay-' + token).encode() not in cmd: raise RuntimeError('Capture identity does not match')
path = root + 'source'
with open(path + '.tmp', 'w') as f: f.write(video)
os.replace(path + '.tmp', path)
'''
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - ' + run_id + ' ' + video_id
    result = subprocess.run(SSH + [command], input=code.encode(), stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, timeout=15)
    if result.returncode:
        raise OSError('Could not update capture source')


class VideoPresentationError(OSError):
    """Firefox could not confirm video-only capture."""


FULLSCREEN_STATES = {
    'not-checked', 'source-mismatch', 'no-video', 'ad-playing', 'video-ended', 'video-paused',
    'video-buffering', 'page-unfocused', 'wrong-fullscreen-element', 'fullscreen-geometry', 'audio-switch-requested',
    'fullscreen-disabled', 'can-enter', 'no-fullscreen-button', 'fullscreen', 'fullscreen-unstable',
}
FULLSCREEN_MESSAGES = {
    'ad-playing': 'A YouTube ad did not finish before Firefox capture timed out. Try the title again.',
    'video-buffering': 'Firefox is still buffering the video. Try again shortly.',
    'video-paused': 'The video paused in Firefox before capture could begin. Try the title again.',
}


def require_video_fullscreen(video_id):
    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
        raise ValueError('Invalid YouTube video ID')
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - capture-fullscreen ' + video_id
    try:
        result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=39)
    except subprocess.TimeoutExpired as error:
        raise VideoPresentationError('helper-timeout') from error
    except OSError as error:
        raise VideoPresentationError('helper-unreachable') from error
    if result.returncode:
        raise VideoPresentationError('helper-failed')
    try:
        info = json.loads(result.stdout)
        state, seen = info['state'], info['seen']
        clicks, errors, elapsed = info['clicks'], info['errors'], info['ms']
        if (state not in FULLSCREEN_STATES or not isinstance(seen, list)
                or len(seen) > len(FULLSCREEN_STATES) or any(value not in FULLSCREEN_STATES for value in seen)
                or any(type(value) is not int for value in (clicks, errors, elapsed))
                or not 0 <= errors <= clicks <= 3 or not 0 <= elapsed <= 39000):
            raise ValueError('Invalid fullscreen result')
    except (ValueError, TypeError, KeyError) as error:
        raise VideoPresentationError('invalid-helper-response') from error
    print(f'Firefox fullscreen state={state} seen={",".join(seen)} clicks={clicks} '
          f'click_errors={errors} elapsed_ms={elapsed}', flush=True)
    if state != 'fullscreen':
        raise VideoPresentationError(state)


def start_capture(quality=None, video_id=None):
    global capture_process, capture_run_id, capture_quality
    quality = os.environ.get('OPENPLAY_CAPTURE_QUALITY', '720p30') if quality is None else quality
    if quality not in ('360p15', '480p30', '720p15', '720p30'):
        raise ValueError('Unsupported capture quality')
    if video_id is not None and (not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id)):
        raise ValueError('Invalid YouTube video ID')
    with CAPTURE_LOCK:
        if capture_process is not None and capture_process.poll() is None:
            if capture_quality != quality:
                raise OSError('Another capture quality is running')
            if video_id is not None:
                update_capture_source(capture_run_id, video_id)
            return
        # Refuse to overlap a capture left by another adapter or a manual test.
        result = subprocess.run(SSH + [PREFIX + CONTAINER + ' pidof ffmpeg'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=12)
        if result.returncode == 0:
            raise OSError('Another capture is running')
        if result.returncode != 1:
            raise OSError('Cannot check capture status')
        capture_run_id = secrets.token_hex(16)
        script = pathlib.Path(__file__).with_name('start_vm_capture.py')
        capture_quality = quality
        args = [sys.executable, str(script), '--duration', '28800', '--run-id', capture_run_id, '--lease-seconds', '75', '--quality', quality]
        if video_id is not None:
            args += ['--video-id', video_id]
        capture_process = subprocess.Popen(args,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))


def stop_capture():
    """Ask only this adapter's capture supervisor to stop its encoder."""
    with CAPTURE_LOCK:
        if capture_process is None or capture_process.poll() is not None:
            return
        if not capture_run_id or not re.fullmatch(r'[0-9a-f]{32}', capture_run_id):
            raise OSError('Capture identity unavailable')
        code = '''import sys, time
token = sys.argv[1]
path = '/dev/shm/openplay-live/' + token + '/stop'
for attempt in range(30):
    try:
        open(path, 'x').close()
        sys.exit(0)
    except FileExistsError:
        sys.exit(0)
    except FileNotFoundError:
        time.sleep(.1)
sys.exit(1)
'''
        command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - ' + capture_run_id
        result = subprocess.run(SSH + [command], input=code.encode(), stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
        if result.returncode and capture_process.poll() is None:
            raise OSError('Could not stop capture')
        # Do not report a completed stop while the old supervisor can still
        # be mistaken for a reusable capture by a quick pause/resume.
        try:
            capture_process.wait(timeout=20)
        except subprocess.TimeoutExpired as error:
            raise OSError('Capture is still stopping') from error


def capture_status():
    with CAPTURE_LOCK:
        if capture_process is None:
            return 'idle'
        if capture_process.poll() is not None:
            return 'stopped'
        return 'ready' if playlist_ready(capture_run_id) else 'starting'


def remember_source(video_id):
    global source_video_id, source_idle_at, source_resume_at
    source_video_id = video_id
    source_idle_at = time.monotonic() + SOURCE_IDLE_SECONDS
    source_resume_at = None


def unload_idle_video(video_id):
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - unload-video ' + video_id
    result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=12)
    if result.returncode:
        raise OSError('Firefox idle unload failed')
    position = json.loads(result.stdout)
    if position is not None and (type(position) is not int or position < 0):
        raise ValueError('Invalid Firefox resume position')
    return position


def check_idle_source(now):
    global source_video_id, source_idle_at, source_resume_at
    # Yield to user controls and the signed-in library instead of canceling them.
    with CONTROL_ACTIVITY:
        if capture_controls_pending or not CONTROL_LOCK.acquire(blocking=False):
            return
    try:
        if STOPPING.is_set() or source_idle_at is None:
            return
        with CAPTURE_LOCK:
            if capture_process is not None and capture_process.poll() is None:
                source_idle_at = now + SOURCE_IDLE_SECONDS
                return
        if now < source_idle_at:
            return
        try:
            source_resume_at = unload_idle_video(source_video_id)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            source_idle_at = now + SOURCE_IDLE_SECONDS
            print('Firefox idle video could not be unloaded. Cleanup will retry.', flush=True)
            return
        source_idle_at = None
        if source_resume_at is None:
            source_video_id = None
        else:
            print('Firefox unloaded the idle OpenPlay video and saved its resume position.', flush=True)
    finally:
        CONTROL_LOCK.release()


def watch_idle_source():
    while not STOPPING.wait(2):
        check_idle_source(time.monotonic())


def pause_source():
    """Pause Firefox, or close its active source tab if no pause can be confirmed."""
    script = pathlib.Path(__file__).with_name('vm_source_control.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - pause'
    try:
        result = subprocess.run(SSH + [command], input=script, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
    except subprocess.TimeoutExpired:
        result = None
    if result is not None and not result.returncode:
        return 'paused'
    # Firefox may not have published MPRIS yet even while media is playing.
    # Resetting the dedicated source tab stops that media without toggling an
    # unknown state; the caller must still report that pause was not confirmed.
    for index, cmd in enumerate(blank_source_commands()):
        result = subprocess.run(SSH + [cmd], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
        if result.returncode:
            raise OSError('Source reset failed')
        if index in (0, 1):
            time.sleep(0.6 if index == 0 else 0.2)
    wait_for_blank_title()
    return 'closed'


def ensure_source_playing(video_id):
    """Start only the matching video; a keyboard gesture is attempted once."""
    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
        raise ValueError('Invalid YouTube video ID')
    script = pathlib.Path(__file__).with_name('vm_source_control.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - ensure-play ' + video_id
    def probe():
        result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=10)
        if result.returncode:
            raise OSError('Source playback check failed')
        return result.stdout.strip() == b'playing'
    # A newly navigated Firefox page can take time to register its MPRIS
    # session. Avoid sending a toggle while autoplay may already be starting.
    for attempt in range(12):
        if probe():
            return True
        if attempt < 11:
            time.sleep(1)
    key = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool key k'
    result = subprocess.run(SSH + [key], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if result.returncode:
        raise OSError('Browser control failed')
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        time.sleep(1)
        if probe():
            return True
    return False


def blank_source_commands():
    xdotool = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool '
    return [xdotool+'key Escape', xdotool+'key ctrl+l',
            xdotool+'type --clearmodifiers --delay 1 about:blank', xdotool+'key Return']


def control_commands(action, video_id=None, start_at=0):
    """Return shell-safe commands; all variable input is validated first."""
    xdotool = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool '
    if action == 'open':
        if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
            raise ValueError('Invalid YouTube video ID')
        url = 'https://www.youtube.com/watch?v='+video_id
        if start_at:
            if type(start_at) is not int or not 1 <= start_at <= 604800:
                raise ValueError('Invalid playback position')
            url = shlex.quote(url + '&t=' + str(start_at))
            # The Windows route passes the command through a second SSH shell.
            if HOP:
                url = shlex.quote(url)
        return blank_source_commands() + [xdotool+'key ctrl+l',
                xdotool+'type --clearmodifiers --delay 1 '+url,
                xdotool+'key Return']
    key = {'toggle': 'k', 'back': 'j', 'forward': 'l'}.get(action)
    if not key:
        raise ValueError('Unsupported browser action')
    return [xdotool+'key '+key]


def open_source(video_id, start_at, title=None):
    for index, command in enumerate(control_commands('open', video_id, start_at)):
        result = subprocess.run(SSH + [command], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
        if result.returncode:
            raise OSError('Browser control failed')
        if index in (0, 1, 4):
            time.sleep(0.6 if index == 0 else 0.2)
        if index == 3:
            wait_for_blank_title()
    if title is not None:
        wait_for_source_title(title)


def confirm_source_position(video_id, start_at):
    """Confirm a matching MPRIS session reached the requested position."""
    script = pathlib.Path(__file__).with_name('vm_source_control.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - position ' + video_id
    for attempt in range(3):
        try:
            result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, timeout=5)
            if result.returncode == 0 and result.stdout.strip().isdigit():
                seconds = int(result.stdout) / 1_000_000
                if max(0, start_at - 3) <= seconds <= start_at + 8:
                    return True
        except (OSError, subprocess.TimeoutExpired):
            return False
        if attempt < 2:
            time.sleep(0.5)
    return False


def normalize_source_title(expected):
    if not isinstance(expected, str) or not expected.strip() or len(expected) > 200 or not expected.isprintable():
        raise ValueError('Invalid source title')
    return ' '.join(expected.casefold().split())


def wait_for_source_title(expected, timeout=20):
    expected = normalize_source_title(expected)
    command = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool getactivewindow getwindowname'
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = subprocess.run(SSH + [command], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
        if result.returncode == 0:
            title = ' '.join(result.stdout.decode('utf-8', errors='replace').casefold().split())
            if expected in title:
                return
        time.sleep(0.4)
    raise OSError('Source navigation timed out')


def wait_for_blank_title(timeout=8):
    command = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool getactivewindow getwindowname'
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = subprocess.run(SSH + [command], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
        if result.returncode == 0:
            title = result.stdout.decode('utf-8', errors='replace').strip().casefold()
            if title in ('mozilla firefox', 'firefox') or title.startswith('about:blank'):
                return
        time.sleep(0.3)
    raise OSError('Source reset timed out')


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def json_error(self, status, message):
        payload = json.dumps({'error': message}).encode()
        self.send_response(status); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.wfile.write(payload)

    def do_POST(self):
        global capture_lease
        if self.path not in ('/capture/control', '/capture/start', '/capture/stop'):
            self.send_error(404); return
        if self.headers.get('Origin') not in ORIGINS or self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
            self.send_error(403); return
        response = {'ok': True}
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= 512:
                raise ValueError('Invalid request length')
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError('Expected an object')
            if self.path == '/capture/start':
                if set(body) - {'quality', 'videoId'} or ('quality' in body and not isinstance(body['quality'], str)):
                    raise ValueError('Unexpected capture arguments')
                with capture_controls():
                    video_id = body.get('videoId')
                    require_video_fullscreen(video_id)
                    start_capture(body.get('quality'), video_id)
                    remember_source(video_id)
                    capture_lease = secrets.token_hex(16)
                    response['lease'] = capture_lease
                    print('Firefox capture started with fullscreen video confirmed.', flush=True)
            elif self.path == '/capture/stop':
                lease = body.get('lease')
                if set(body) - {'lease'} or ('lease' in body and
                        (not isinstance(lease, str) or not re.fullmatch(r'[0-9a-f]{32}', lease))):
                    raise ValueError('Unexpected capture arguments')
                # Also wait for Firefox control to finish if its client timed out.
                with capture_controls():
                    if lease is not None and (not capture_lease or not secrets.compare_digest(lease, capture_lease)):
                        response['released'] = False
                    else:
                        stop_capture()
                        try:
                            outcome = pause_source()
                            capture_lease = None
                            response['sourcePaused'] = outcome != 'closed'
                            if outcome == 'closed':
                                response['sourceClosed'] = True
                        except (OSError, subprocess.TimeoutExpired):
                            # The encoder stop succeeded even if Firefox has no
                            # active MPRIS session or cannot be reached.
                            response['sourcePaused'] = False
                        if source_video_id is not None and source_resume_at is None:
                            remember_source(source_video_id)
            else:
                action = body.get('action')
                start_at = body.get('startAt', 0)
                if 'startAt' in body and (action not in ('open', 'play') or type(start_at) is not int
                                          or not 0 <= start_at <= 604800):
                    raise ValueError('Invalid playback position')
                video_id = body.get('videoId')
                title = body.get('title')
                if action == 'open' and 'title' in body:
                    normalize_source_title(title)
                if action in ('open', 'play'):
                    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
                        raise ValueError('Invalid YouTube video ID')
                else:
                    commands = control_commands(action)
                with capture_controls():
                    if action == 'open':
                        capture_lease = None
                        remember_source(video_id)
                        open_source(video_id, start_at, title)
                    elif action == 'play':
                        if source_video_id == video_id and source_resume_at is not None:
                            wait_for_blank_title(timeout=1)
                            start_at = start_at or min(source_resume_at, 604800)
                            open_source(video_id, start_at)
                        remember_source(video_id)
                        response['sourcePlaying'] = ensure_source_playing(video_id)
                        capture_lease = None
                        if start_at and response['sourcePlaying']:
                            response['positionConfirmed'] = confirm_source_position(video_id, start_at)
                    else:
                        for command in commands:
                            result = subprocess.run(SSH + [command], stdout=subprocess.DEVNULL,
                                                    stderr=subprocess.DEVNULL, timeout=15)
                            if result.returncode:
                                raise OSError('Browser control failed')
        except (ValueError, TypeError, json.JSONDecodeError):
            self.send_error(400); return
        except AdapterStopping:
            self.json_error(503, 'Firefox capture is shutting down.'); return
        except VideoPresentationError as error:
            reason = str(error) or 'unconfirmed'
            print(f'Firefox capture declined: fullscreen reason={reason}.', flush=True)
            message = FULLSCREEN_MESSAGES.get(reason,
                'Firefox could not enter fullscreen. Capture was not started. Try the title again.')
            self.json_error(409, message); return
        except (OSError, subprocess.TimeoutExpired) as error:
            if str(error) == 'Another capture is running':
                self.json_error(409, 'Another capture is finishing. Please try again shortly.'); return
            if str(error) == 'Another capture quality is running':
                self.json_error(409, 'Stop the current video before changing capture quality.'); return
            if str(error) == 'Source navigation timed out':
                self.json_error(504, 'The selected video did not finish opening. Please try again.'); return
            if str(error) == 'Source reset timed out':
                self.json_error(504, 'The browser did not become ready for a new video. Please try again.'); return
            self.json_error(502, 'Could not reach or start the VM capture.'); return
        payload = json.dumps(response, separators=(',', ':')).encode()
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.wfile.write(payload)

    def do_GET(self):
        if STOPPING.is_set():
            self.json_error(503, 'Firefox capture is shutting down.')
            return
        url = urlsplit(self.path)
        if url.path == '/capture/youtube-library':
            if not VM_LOCAL:
                self.send_error(404)
                return
            try:
                args = parse_qs(url.query, max_num_fields=2)
                data = youtube_library(args.get('view', [''])[0], args.get('q', [''])[0])
            except BlockingIOError as error:
                self.json_error(409, str(error))
                return
            except ValueError:
                self.json_error(400, 'Invalid YouTube library request.')
                return
            except (OSError, subprocess.TimeoutExpired):
                self.json_error(502, 'Could not read the signed-in YouTube browser.')
                return
            payload = json.dumps(data, separators=(',', ':')).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(payload)
            return
        if self.path == '/capture/status':
            try:
                payload = json.dumps({'state': capture_status()}).encode()
            except (OSError, ValueError, subprocess.TimeoutExpired):
                self.send_error(502); return
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.wfile.write(payload)
            return
        name = self.path.split('?', 1)[0].removeprefix('/capture/')
        if not re.fullmatch(r'(?:index\.m3u8|init\.mp4|seg\d{5}\.m4s)', name):
            self.send_error(404); return
        with CAPTURE_LOCK:
            token = capture_run_id if capture_process is not None and capture_process.poll() is None else None
        if token is None:
            self.send_error(404); return
        try:
            data = media_reader.read(name, token)
        except TimeoutError:
            self.send_error(504); return
        except OSError:
            self.send_error(502); return
        if data is None:
            self.send_error(404); return
        self.send_response(200)
        self.send_header('Content-Type', 'application/vnd.apple.mpegurl' if name.endswith('.m3u8') else 'video/mp4')
        self.send_header('Content-Length', str(len(data)))
        self.send_header('Cache-Control', 'no-store'); self.end_headers()
        try: self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError): pass


def serve(port):
    def request_shutdown(_signum, _frame):
        STOPPING.set()

    with http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler) as server:
        signal.signal(signal.SIGINT, request_shutdown)
        signal.signal(signal.SIGTERM, request_shutdown)
        server.timeout = 0.25
        threading.Thread(target=watch_idle_source, daemon=True).start()
        while not STOPPING.is_set():
            server.handle_request()

    if not CONTROL_LOCK.acquire(timeout=10):
        print('Firefox control is still busy. The capture inactivity timeout remains active.', flush=True)
        return
    try:
        stop_capture()
    except (OSError, subprocess.TimeoutExpired):
        print('Capture shutdown could not be confirmed. The capture inactivity timeout remains active.', flush=True)
    finally:
        CONTROL_LOCK.release()


if __name__ == '__main__':
    port = int(os.environ.get('OPENPLAY_CAPTURE_BIND_PORT', '8790'))
    if not 1 <= port <= 65535:
        raise ValueError('Invalid loopback adapter port')
    serve(port)
