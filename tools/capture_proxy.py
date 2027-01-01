"""Loopback-only diagnostics for the short-lived VM browser capture.

This is not a remote-facing service. It permits only fixed commands and media
paths and does not persist or log browser/session contents.
"""
import base64
from contextlib import contextmanager
import hashlib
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
capture_started_at = 0
capture_monitor = None
capture_quality = None
capture_lease = None
source_owner = None
native_relay = None
source_video_id = None
source_idle_at = None
source_resume_at = None
source_preferences = {}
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


def read_packet(stream):
    header = stream.read(4)
    if len(header) != 4:
        raise OSError('Missing media header')
    size = int.from_bytes(header, 'big', signed=True)
    if size == -1:
        return None
    if not 0 <= size <= 8 * 1024 * 1024:
        raise ValueError('Invalid media size')
    data = stream.read(size)
    if len(data) != size:
        raise OSError('Truncated media')
    return data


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
            try:
                while True:
                    replies.put(read_packet(process.stdout))
            except (ValueError, OSError):
                replies.put(False)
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
                if reply is False:
                    raise OSError('Media reader disconnected')
                return reply
            except queue.Empty:
                self._reset()
                raise TimeoutError('Media reader timed out')
            except (OSError, ValueError):
                self._reset()
                raise OSError('Media reader failed')


media_reader = MediaReader()


def playlist_ready(run_id):
    if not re.fullmatch(r'[0-9a-f]{32}', run_id or ''):
        return False
    return media_reader.read('ready', run_id) == b'1'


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
    global capture_process, capture_run_id, capture_quality, capture_started_at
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
            # A leading dash is valid in YouTube IDs. Keep it inside the option.
            args.append('--video-id=' + video_id)
        capture_started_at = time.monotonic()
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


def capture_tag(lease):
    return hashlib.sha256(lease.encode()).hexdigest()[:24]


def capture_status():
    with CAPTURE_LOCK:
        if capture_process is None:
            return 'idle'
        if capture_process.poll() is not None:
            return 'stopped'
        run_id = capture_run_id
    ready = playlist_ready(run_id)
    with CAPTURE_LOCK:
        if run_id != capture_run_id or capture_process is None:
            return 'idle'
        return 'ready' if ready else 'starting'


def capture_details():
    lease = capture_lease
    status = {'state': capture_status()}
    if source_owner and not lease and source_idle_at is not None:
        status['opening'] = True
    if lease and lease == capture_lease and status['state'] in ('ready', 'starting'):
        status['tag'] = capture_tag(lease)
        monitor = capture_monitor
        if monitor and monitor.lease == lease:
            status['reloads'] = monitor.total
            if monitor.ended is not None:
                status['endedAtCapture'] = monitor.ended
            if monitor.sample:
                status.update(sourceSeconds=monitor.sample[0], captureSeconds=monitor.sample[1])
            if monitor.failed and status['state'] == 'ready':
                status.update(state='source-error', firefoxFailedAt=monitor.position)
    return status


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


class CaptureMonitor:
    """One Firefox selection, including the pending reload and its deadline."""

    def __init__(self, lease, position=0):
        self.lease = lease
        self.position = position
        self.next_poll = self.retries = self.total = self.advances = 0
        self.deadline = self.sample = self.ended = None
        self.failed = False

    @property
    def can_retry(self):
        # Keep a hard ceiling even if brief recoveries repeatedly reset the streak.
        return self.retries < 2 and self.total < 4

    def observe(self, now, value, elapsed):
        if value == 'ended':
            self.deadline = None
            if self.ended is None:
                self.ended = elapsed
        elif type(value) is int and value >= 0:
            self.ended = None
            if value != self.position:
                self.deadline = None
            self.advances = self.advances + 1 if value > self.position else 0
            if self.advances >= 2:
                self.retries = 0
            self.position = value
            self.sample = (value, elapsed)
        elif value in ('native-error', 'watch-error'):
            self.failed = True
        elif value == 'retried' and self.can_retry:
            self.retries += 1
            self.total += 1
            self.advances = 0
            self.deadline = now + 30
            # A confirmed recurrence can exhaust the viewer's entire audio
            # reserve. Check at the usual cadence, keeping the full deadline
            # when the player is still loading or the observation is unclear.
            self.next_poll = now + 4
            print(f'Firefox player error: retry {self.retries} at {self.position}s', flush=True)
        if self.deadline is not None and now >= self.deadline:
            self.failed = True


def monitor_capture(now):
    # Caller holds CONTROL_LOCK, but never hold CAPTURE_LOCK over Docker I/O.
    global capture_monitor
    if not VM_LOCAL or not capture_lease or not source_video_id:
        return
    if not capture_monitor or capture_monitor.lease != capture_lease:
        capture_monitor = CaptureMonitor(capture_lease)
    monitor = capture_monitor
    if now < monitor.next_poll or monitor.failed:
        return
    monitor.next_poll = now + 4
    cmd = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - check-capture '
    cmd += f'{source_video_id} {monitor.position} {int(monitor.can_retry)}'
    try:
        result = subprocess.run(SSH + [cmd], input=pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes(),
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=4, check=True)
        value = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        value = None
    monitor.observe(now, value, round(time.monotonic() - capture_started_at, 2))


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
            active = capture_process is not None and capture_process.poll() is None
        if active:
            source_idle_at = now + SOURCE_IDLE_SECONDS
            monitor_capture(now)
            return
        if now < source_idle_at:
            return
        try:
            source_resume_at = unload_idle_video(source_video_id)
        except (OSError, ValueError, subprocess.TimeoutExpired):
            source_idle_at = now + SOURCE_IDLE_SECONDS
            print('Firefox idle video could not be unloaded. Cleanup will retry.', flush=True)
            return
        close_native()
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


def close_native():
    global native_relay
    if native_relay:
        native_relay.close()
        native_relay = None


def native_command(action):
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes()
    result = subprocess.run(['docker','exec','-i','--user','1000:1000',CONTAINER,
        'python3','-','native-control',native_relay.url,action], input=script,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=6)
    if result.returncode:
        return False
    if action == 'position':
        return json.loads(result.stdout)
    return result.stdout.strip() == b'true'


def pause_source():
    """Pause Firefox, or close its active source tab if no pause can be confirmed."""
    if native_relay and native_command('pause'):
        return 'paused'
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


def watch_progress(video_id):
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - watch-progress ' + video_id
    try:
        result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, timeout=4, check=True)
        return json.loads(result.stdout)
    except (ValueError, OSError, subprocess.SubprocessError):
        return 'unknown'


def ensure_source_playing(video_id):
    """Start only the matching video; a keyboard gesture is attempted once."""
    if native_relay:
        if native_relay.video_id != video_id:
            raise OSError('Firefox selection changed')
        for _ in range(10):
            if native_command('ready'):
                subprocess.run(SSH + [PREFIX+'-e DISPLAY=:0 '+CONTAINER+' xdotool key p'], timeout=5)
                return True
            time.sleep(0.3)
        raise OSError('Firefox source not ready')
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
    started = time.monotonic()
    for attempt in range(12):
        if probe():
            return True
        if VM_LOCAL and attempt in (0, 3, 11):
            state = watch_progress(video_id)
            if state == 'playing':
                print('Firefox confirmed advancing media time.', flush=True)
                return True
            if state == 'source-mismatch':
                raise OSError('Firefox selection changed')
            if state == 'paused' and attempt >= 3:
                break
            if attempt == 11:
                # Never toggle a buffering, unfocused or unknown page.
                return False
        if attempt < 11:
            # Include the browser sample in the original registration grace period.
            time.sleep(max(0, started + attempt + 1 - time.monotonic()))
    key = PREFIX + '-e DISPLAY=:0 ' + CONTAINER + ' xdotool key k'
    result = subprocess.run(SSH + [key], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if result.returncode:
        raise OSError('Browser control failed')
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        time.sleep(1)
        if probe() or (VM_LOCAL and watch_progress(video_id) == 'playing'):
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


def open_source(video_id, start_at, *, live=False, skip=True, quality=None):
    global native_relay
    commands = control_commands('open', video_id, start_at)
    close_native()
    if VM_LOCAL and not live:
        from firefox_relay import Relay
        try:
            native_relay = Relay(video_id, start_at, skip, quality)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            print(f'Using the signed-in YouTube page after relay failure ({type(error).__name__}).', flush=True)
        else:
            commands[-2] = commands[-2].split('--delay 1 ')[0] + '--delay 1 ' + shlex.quote(native_relay.url)
            print('Firefox selected local media playback.', flush=True)
    for index, command in enumerate(commands):
        result = subprocess.run(SSH + [command], stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=15)
        if result.returncode:
            raise OSError('Browser control failed')
        if index in (0, 1, 4):
            time.sleep(0.6 if index == 0 else 0.2)
        if index == 3:
            wait_for_blank_title()
    if not native_relay:
        wait_for_source_video(video_id)


def confirm_source_position(video_id, start_at):
    """Confirm the current Firefox page reached the requested position."""
    if native_relay:
        if native_relay.video_id != video_id:
            return False
        for attempt in range(5):
            try:
                seconds = native_command('position')
            except (ValueError, OSError, subprocess.TimeoutExpired):
                return False
            if type(seconds) in (float, int) and max(0, start_at - 3) <= seconds <= start_at + 8:
                return True
            if attempt < 4:
                time.sleep(0.4)
        return False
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


def owns_source(lease, video_id):
    return (source_owner is not None and secrets.compare_digest(lease, source_owner)
            and video_id is not None and video_id == source_video_id)


def wait_for_source_video(video_id):
    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
        raise ValueError('Invalid YouTube video ID')
    script = pathlib.Path(__file__).with_name('vm_youtube_feed.py').read_bytes()
    command = HOP + 'docker exec -i --user 1000:1000 ' + CONTAINER + ' python3 - source-ready ' + video_id
    result = subprocess.run(SSH + [command], input=script, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=23)
    state = result.stdout.strip()
    if result.returncode or state not in (b'"ready"', b'"source-mismatch"', b'"no-video"', b'"navigating"'):
        raise OSError('Firefox navigation check failed')
    print('Firefox watch page state=' + json.loads(state), flush=True)
    if state != b'"ready"':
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

    def write_payload(self, payload):
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            # The viewer navigated away or cancelled a library request.
            self.close_connection = True

    def json_error(self, status, message):
        payload = json.dumps({'error': message}).encode()
        self.send_response(status); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.write_payload(payload)

    def do_POST(self):
        global capture_lease, source_owner, capture_monitor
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
            # A single-use lease exists before opening Firefox, so even a
            # cancelled open or a lost start response has scoped cleanup.
            lease = body.get('lease')
            if not isinstance(lease, str) or not re.fullmatch(r'[0-9a-f]{32}', lease):
                raise ValueError('Missing capture lease')
            video_id = body.get('videoId')
            if self.path == '/capture/start':
                if set(body) - {'quality', 'videoId', 'lease'} or ('quality' in body and not isinstance(body['quality'], str)):
                    raise ValueError('Unexpected capture arguments')
                with capture_controls():
                    if not owns_source(lease, video_id):
                        self.json_error(409, 'This Firefox session has been replaced.')
                        return
                    require_video_fullscreen(video_id)
                    start_capture(body.get('quality'), video_id)
                    remember_source(video_id)
                    capture_lease = lease
                    response['lease'] = capture_lease
                    response['tag'] = capture_tag(capture_lease)
                    print('Firefox capture started with fullscreen video confirmed.', flush=True)
            elif self.path == '/capture/stop':
                if set(body) != {'lease'}:
                    raise ValueError('Unexpected capture arguments')
                # Also wait for Firefox control to finish if its client timed out.
                with capture_controls():
                    if not source_owner or not secrets.compare_digest(lease, source_owner):
                        response['released'] = False
                    else:
                        stop_capture()
                        try:
                            outcome = pause_source()
                            capture_lease = source_owner = None
                            capture_monitor = None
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
                if action in ('open', 'play'):
                    if not isinstance(video_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{11}', video_id):
                        raise ValueError('Invalid YouTube video ID')
                else:
                    commands = control_commands(action)
                with capture_controls():
                    if action == 'open':
                        if capture_lease:
                            # A new selection needs a fresh encoder timeline.
                            stop_capture()
                        capture_lease = None
                        source_owner = lease
                        capture_monitor = CaptureMonitor(lease, start_at)
                        remember_source(video_id)
                        source_preferences.update(live=body.get('live') is True,
                            skip=body.get('skipSponsors') is not False, quality=body.get('quality'))
                        open_source(video_id, start_at, **source_preferences)
                        response['sourceKind'] = 'relay' if native_relay else 'watch'
                    elif action == 'play':
                        if not owns_source(lease, video_id) or capture_lease:
                            self.json_error(409, 'This Firefox session has been replaced.')
                            return
                        if source_video_id == video_id and source_resume_at is not None:
                            wait_for_blank_title(timeout=1)
                            start_at = start_at or min(source_resume_at, 604800)
                            open_source(video_id, start_at, **source_preferences)
                            capture_monitor = CaptureMonitor(lease, start_at)
                        remember_source(video_id)
                        response['sourcePlaying'] = ensure_source_playing(video_id)
                        if start_at and response['sourcePlaying']:
                            response['positionConfirmed'] = confirm_source_position(video_id, start_at)
                    else:
                        if not capture_lease or not secrets.compare_digest(lease, capture_lease):
                            self.json_error(409, 'This Firefox session has been replaced.')
                            return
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
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.write_payload(payload)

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
            self.write_payload(payload)
            return
        if self.path == '/capture/status':
            try:
                payload = json.dumps(capture_details()).encode()
            except (OSError, ValueError, subprocess.TimeoutExpired):
                self.send_error(502); return
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(payload))); self.send_header('Cache-Control', 'no-store'); self.end_headers(); self.write_payload(payload)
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
        self.write_payload(data)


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
        close_native()
    except (OSError, subprocess.TimeoutExpired):
        print('Capture shutdown could not be confirmed. The capture inactivity timeout remains active.', flush=True)
    finally:
        CONTROL_LOCK.release()


if __name__ == '__main__':
    port = int(os.environ.get('OPENPLAY_CAPTURE_BIND_PORT', '8790'))
    if not 1 <= port <= 65535:
        raise ValueError('Invalid loopback adapter port')
    serve(port)
