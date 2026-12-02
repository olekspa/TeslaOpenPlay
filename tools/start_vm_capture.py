"""Run a bounded OpenPlay browser-capture test on the configured capture host.

The signed-in browser container and its PulseAudio service must already exist.
The generated rolling HLS lives in the container's /dev/shm, not on disk.
This is a local diagnostic; it does not configure a service or remote access.
"""
import argparse
import os
import re
import secrets
import pathlib
import subprocess

profiles = {
    '360p15': (640, 360, 15, 850, 1400),
    '480p30': (854, 480, 30, 1550, 2100),
    '720p15': (1280, 720, 15, 1800, 2500),
    '720p30': (1280, 720, 30, 2500, 3200),
}

parser = argparse.ArgumentParser()
parser.add_argument('--duration', type=int, default=90)
parser.add_argument('--run-id', default=None)
parser.add_argument('--lease-seconds', type=int, default=0)
parser.add_argument('--quality', choices=profiles, default='720p30')
parser.add_argument('--video-id', default=None)
args = parser.parse_args()
if not 10 <= args.duration <= 28800:
    parser.error('duration must be between 10 and 28800 seconds')
run_id = args.run_id or secrets.token_hex(16)
if not re.fullmatch(r'[0-9a-f]{32}', run_id):
    parser.error('run-id must be 32 lowercase hexadecimal characters')
if args.lease_seconds and not 10 <= args.lease_seconds <= 300:
    parser.error('lease-seconds must be zero or between 10 and 300')
if args.video_id is not None and not re.fullmatch(r'[A-Za-z0-9_-]{11}', args.video_id):
    parser.error('invalid video-id')
vm_local = os.environ.get('OPENPLAY_VM_LOCAL') == '1'
if vm_local and os.name == 'nt':
    parser.error('VM-local mode requires the Linux VM')
ssh = (['bash', '-c'] if vm_local else
       ['ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '--',
        os.environ.get('OPENPLAY_CAPTURE_SSH_TARGET', 'openplay-capture')])
remote = '' if vm_local else os.environ.get('OPENPLAY_CAPTURE_SSH_HOP', '').strip()
if remote:
    remote += ' '
container = 'docker exec --user 1000:1000 '
width, height, fps, bitrate, peak_bitrate = profiles[args.quality]
video_filters = 'format=nv12,hwupload'
if height < 720:
    video_filters += f',scale_vaapi=w={width}:h={height}'
gop = str(fps * 2)
directory = '/dev/shm/openplay-live/' + run_id
# The marker in argv lets the adapter verify which encoder owns the capture.
argv = ['ffmpeg', '-y', '-hide_banner', '-loglevel', 'error',
        '-init_hw_device', 'vaapi=va:/dev/dri/renderD128', '-filter_hw_device', 'va',
        '-f', 'x11grab', '-video_size', '1280x720', '-framerate', str(fps), '-i', ':0.0',
        '-f', 'pulse', '-i', 'null.monitor', '-t', str(args.duration),
        '-vf', video_filters, '-c:v', 'h264_vaapi',
        '-fps_mode', 'cfr', '-r', str(fps),
        '-rc_mode', 'VBR', '-b:v', f'{bitrate}k', '-maxrate', f'{peak_bitrate}k', '-bufsize', f'{peak_bitrate * 2}k',
        '-g', gop, '-keyint_min', gop, '-sc_threshold', '0',
        '-c:a', 'aac', '-b:a', '96k', '-metadata', 'comment=openplay-'+run_id,
        '-f', 'hls', '-hls_time', '2', '-hls_list_size', '6',
        '-hls_delete_threshold', '12',
        '-hls_flags', 'delete_segments+independent_segments+temp_file',
        '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4',
        '-hls_segment_filename', directory + '/seg%05d.m4s',
        directory + '/index.m3u8']
pause_script = pathlib.Path(__file__).with_name('vm_source_control.py').read_bytes()
wrapper = f'''import ctypes, os, re, shutil, signal, subprocess, sys, time
directory = {directory!r}
pidfile = directory + '/encoder.pid'
lease = directory + '/lease'
stopfile = directory + '/stop'
source_file = directory + '/source'
ttl = {args.lease_seconds}
signal.signal(signal.SIGHUP, signal.SIG_IGN)
stop_requested = False
def request_stop(_signum, _frame):
    global stop_requested
    stop_requested = True

signal.signal(signal.SIGINT, request_stop)
signal.signal(signal.SIGTERM, request_stop)
os.makedirs(os.path.dirname(directory), exist_ok=True)
os.mkdir(directory, 0o700)
expected_parent = os.getpid()
def stop_if_parent_dies():
    # The container supervisor is single-threaded. Fail closed if Linux cannot
    # arrange a signal for the encoder when this supervisor unexpectedly exits.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0:
        os._exit(126)
    if os.getppid() != expected_parent:
        os._exit(126)

def finish_encoder(encoder):
    encoder.send_signal(signal.SIGINT)
    try:
        encoder.wait(timeout=4)
        return
    except subprocess.TimeoutExpired:
        encoder.terminate()
    try:
        encoder.wait(timeout=2)
    except subprocess.TimeoutExpired:
        encoder.kill()
        encoder.wait()

proc = None
lease_expired = False
try:
    if ttl:
        open(lease, 'a').close()
    video_id = {args.video_id!r}
    if video_id is not None:
        with open(source_file, 'w') as f:
            f.write(video_id)
    if not stop_requested and not os.path.exists(stopfile):
        proc = subprocess.Popen({argv!r}, preexec_fn=stop_if_parent_dies)
        with open(pidfile, 'w') as f:
            f.write(str(proc.pid))
    while proc is not None and proc.poll() is None:
        if stop_requested or os.path.exists(stopfile):
            stop_requested = True
            break
        if ttl:
            try:
                expired = time.time() - os.path.getmtime(lease) > ttl
            except FileNotFoundError:
                expired = True
            if expired:
                lease_expired = True
                break
        time.sleep(0.25)
finally:
    if proc is not None and proc.poll() is None:
        finish_encoder(proc)
    try:
        with open(source_file) as f:
            video_id = f.read(12)
        if re.fullmatch(r'[A-Za-z0-9_-]{{11}}', video_id):
            # On abandoned-viewer cleanup, Firefox may register its media
            # session slightly late. Retry only the same selected video.
            for attempt in range(5 if lease_expired else 1):
                result = subprocess.run([sys.executable, '-', 'pause-matching', video_id], input={pause_script!r},
                                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10)
                if result.returncode == 0 and result.stdout.strip() == b'ok':
                    break
                if lease_expired and attempt < 4:
                    time.sleep(1)
    except (OSError, subprocess.SubprocessError):
        pass
    shutil.rmtree(directory)
sys.exit(0 if stop_requested or lease_expired or proc is None else (proc.returncode or 0))
'''
command = (remote + 'docker exec -i --user 1000:1000 -e DISPLAY=:0 '
           '-e PULSE_SERVER=unix:/tmp/pulseaudio.sock openplay-browser-gpu python3 -')
print(f'Capturing the VM browser for at most {args.duration} seconds.',flush=True)
subprocess.run(ssh+[command], input=wrapper.encode(), check=True, timeout=args.duration+30)
